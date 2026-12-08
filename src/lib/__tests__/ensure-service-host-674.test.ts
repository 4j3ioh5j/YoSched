import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, statSync, readdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Card #674 round 3: deploy.sh runs scripts/ensure-service-host.sh on the server's service env
// file before the restart. With HOSTNAME=127.0.0.1, Next's router treated every schedule rewrite
// as external (a 500); the server must run as "localhost" and keep listening on IPv4.

const SCRIPT = resolve(__dirname, "../../../scripts/ensure-service-host.sh");
let dir: string;
let file: string;
const run = (f = file) => spawnSync("bash", [SCRIPT, f], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: dir } as unknown as NodeJS.ProcessEnv });

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "esh-674-")); file = join(dir, ".env"); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("card #674: ensure-service-host.sh", () => {
  it("passes bash -n", () => {
    execFileSync("bash", ["-n", SCRIPT]);
  });

  it("replaces HOSTNAME=127.0.0.1, adds IPv4-first, keeps every other line and the file mode", () => {
    writeFileSync(file, "AUTH_URL=https://public.example/yosched\nHOSTNAME=127.0.0.1\nPORT=3000\nDATABASE_URL=postgresql://u:p@127.0.0.1/db\n");
    chmodSync(file, 0o600);
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    expect(readFileSync(file, "utf8")).toBe(
      "AUTH_URL=https://public.example/yosched\nHOSTNAME=localhost\nPORT=3000\nDATABASE_URL=postgresql://u:p@127.0.0.1/db\nNODE_OPTIONS=\"--dns-result-order=ipv4first\"\n",
    );
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(r.stdout).not.toContain("postgresql://"); // never prints the file
    expect(readdirSync(dir)).toEqual([".env"]); // no temp file left behind
  });

  it("is idempotent, and keeps existing NODE_OPTIONS while adding IPv4-first once", () => {
    writeFileSync(file, "NODE_OPTIONS=\"--max-old-space-size=2048\"\nHOSTNAME=127.0.0.1\n");
    expect(run().status).toBe(0);
    const once = readFileSync(file, "utf8");
    expect(once).toBe("NODE_OPTIONS=\"--max-old-space-size=2048 --dns-result-order=ipv4first\"\nHOSTNAME=localhost\n");
    const again = run();
    expect(again.status).toBe(0);
    expect(again.stdout).toContain("already set");
    expect(readFileSync(file, "utf8")).toBe(once);
  });

  it("an empty file gets both lines; a file with no final newline keeps its last line", () => {
    writeFileSync(file, "");
    expect(run().status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("HOSTNAME=localhost\nNODE_OPTIONS=\"--dns-result-order=ipv4first\"\n");
    writeFileSync(file, "PORT=3000");
    expect(run().status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("PORT=3000\nHOSTNAME=localhost\nNODE_OPTIONS=\"--dns-result-order=ipv4first\"\n");
  });

  it("duplicate HOSTNAME lines collapse to one (the last one would otherwise win)", () => {
    writeFileSync(file, "HOSTNAME=127.0.0.1\nHOSTNAME=0.0.0.0\n");
    expect(run().status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("HOSTNAME=localhost\nNODE_OPTIONS=\"--dns-result-order=ipv4first\"\n");
  });

  // Card #676 (review warning on #674): read NODE_OPTIONS the way systemd does.
  it("a single-quoted NODE_OPTIONS keeps its options (systemd strips either quote)", () => {
    writeFileSync(file, "HOSTNAME=localhost\nNODE_OPTIONS='--max-old-space-size=2048'\n");
    expect(run().status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("HOSTNAME=localhost\nNODE_OPTIONS=\"--max-old-space-size=2048 --dns-result-order=ipv4first\"\n");
  });

  it("an unquoted NODE_OPTIONS with several options keeps them all", () => {
    writeFileSync(file, "HOSTNAME=localhost\nNODE_OPTIONS=--a=1 --b\n");
    expect(run().status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("HOSTNAME=localhost\nNODE_OPTIONS=\"--a=1 --b --dns-result-order=ipv4first\"\n");
  });

  it("duplicate NODE_OPTIONS lines: the last one wins (as in systemd), kept once at its place", () => {
    writeFileSync(file, "NODE_OPTIONS=\"--stale\"\nPORT=3000\nNODE_OPTIONS=\"--max-old-space-size=4096\"\nHOSTNAME=127.0.0.1\n");
    expect(run().status).toBe(0);
    expect(readFileSync(file, "utf8")).toBe("PORT=3000\nNODE_OPTIONS=\"--max-old-space-size=4096 --dns-result-order=ipv4first\"\nHOSTNAME=localhost\n");
  });

  it.each([
    ["a double quote inside", "NODE_OPTIONS='--title=\"x\"'\n"],
    ["a backslash", "NODE_OPTIONS=\"--require=a\\\\b\"\n"],
    ["an unmatched quote", "NODE_OPTIONS=\"--max-old-space-size=2048\n"],
  ])("a NODE_OPTIONS value with %s stops the deploy and leaves the file alone", (_, body) => {
    writeFileSync(file, body);
    const r = run();
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("NODE_OPTIONS");
    expect(readFileSync(file, "utf8")).toBe(body);
    expect(readdirSync(dir)).toEqual([".env"]);
  });

  it("a missing file stops the deploy instead of creating one", () => {
    const r = run(join(dir, "missing.env"));
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain("not found");
    expect(readdirSync(dir)).toEqual([]);
  });

  it("deploy.sh runs it on the service env file before the restart, and checks the IPv4 listener", () => {
    const deploy = readFileSync(resolve(__dirname, "../../../scripts/server-update.sh"), "utf8"); // card #613 s4
    const step = deploy.indexOf("bash scripts/ensure-service-host.sh \"$REPO/.env\"");
    const restart = deploy.indexOf("sudo -n systemd-run --unit=yosched-move-first"); // card #753 C2: the restart is the move job
    expect(step).toBeGreaterThan(0);
    expect(step).toBeLessThan(restart);
    expect(deploy).toContain("127.0.0.1:3000");
  });
});
