import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

// Card #753 slice G (PLAN T4): deploy.sh checks the server's public address on the server before it builds. The
// check reads the service settings file the way systemd does (the last AUTH_URL line wins, one pair of matching
// quotes stripped), prints the address and nothing else of the file, and stops the deploy when it is missing or wrong.
// Run here exactly as deploy.sh runs it: pnpm exec tsx, the file path as its one argument, a private HOME.

const ROOT = path.resolve(__dirname, "../../..");
let dir: string;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), "yosched-753g-")); mkdirSync(path.join(dir, "home")); });
afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

function run(file: string) {
  const r = spawnSync("pnpm", ["exec", "tsx", "scripts/check-public-address.ts", file], {
    cwd: ROOT, encoding: "utf8", timeout: 60_000,
    env: { PATH: process.env.PATH, HOME: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "home", ".config") } as unknown as NodeJS.ProcessEnv,
  });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
function envFile(name: string, text: string): string {
  const f = path.join(dir, name);
  writeFileSync(f, text);
  return f;
}
const SECRET = "postgresql://u:marker-753g-secret@127.0.0.1/db";

describe("the deploy's public-address check, slice G", () => {
  it("stops on a missing file, an empty one, no AUTH_URL, and an invalid one, printing no other line", () => {
    for (const [name, text] of [["empty.env", ""], ["none.env", `DATABASE_URL=${SECRET}\nPORT=3000\n`],
      ["ftp.env", `AUTH_URL=ftp://sched.example\nDATABASE_URL=${SECRET}\n`], ["path.env", `AUTH_URL=https://sched.example/other\n`], ["base.env", `AUTH_URL=https://sched.example/yosched\n`],
      ["blank.env", `AUTH_URL=https://sched.example\nAUTH_URL=\n`]] as const) {
      const r = run(envFile(name, text));
      expect(r.code, name).not.toBe(0);
      expect(r.out, name).toMatch(/ABORT/);
      expect(r.out, name).not.toContain("marker-753g-secret");
    }
    const missing = run(path.join(dir, "no-such.env"));
    expect(missing.code).not.toBe(0);
    expect(missing.out).toMatch(/ABORT/);
  }, 120_000);

  it("takes the last AUTH_URL line, strips one pair of quotes, and prints only the address", () => {
    const r = run(envFile("ok.env", `AUTH_URL=ftp://old.example\nDATABASE_URL=${SECRET}\nAUTH_URL="https://sched.example"\n`));
    expect(r.code).toBe(0);
    expect(r.out).toContain("https://sched.example/yosched");
    expect(r.out).not.toContain("marker-753g-secret");
    expect(r.out).not.toContain("old.example");
    const single = run(envFile("single.env", `AUTH_URL='https://sched.example'\n`));
    expect(single.code).toBe(0);
    expect(single.out).toContain("https://sched.example/yosched");
  }, 120_000);

  it("the update script (card #613 s4; deploy.sh runs it on the server) runs it before the build", () => {
    const deploy = readFileSync(path.join(ROOT, "scripts/server-update.sh"), "utf8");
    const check = deploy.indexOf('pnpm exec tsx scripts/check-public-address.ts "$REPO/.env"');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(deploy.indexOf("\npnpm build"));
    expect(deploy.slice(check, check + 200)).toMatch(/\|\| \{ echo "==> ABORT/);
  });
});
