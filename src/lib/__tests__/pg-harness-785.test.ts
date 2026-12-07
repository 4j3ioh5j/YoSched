import { describe, it, expect, afterAll } from "vitest";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg } from "./pg-harness";

// Card #785: deploy tests stalled when another window kept the disk busy. The throwaway test databases skip disk
// syncing; a run that is killed leaves no database folder or server behind (the harness on a signal, and the sweep at
// the start of every vitest run for a run killed outright); the deploy's test step has its own time limit inside the
// capped run, so a timeout stops the tests too.

const ROOT = path.resolve(__dirname, "../../..");
const mine: string[] = [];
const privateTmp = () => { const d = mkdtempSync(path.join(tmpdir(), "ys785-")); mine.push(d); return d; };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; } };
async function until(ok: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (ok()) return true; await new Promise((r) => setTimeout(r, 200)); }
  return ok();
}
afterAll(() => { for (const d of mine) rmSync(d, { recursive: true, force: true }); });

describe("card #785: the test database harness", () => {
  it("skips disk syncing (a throwaway database), and names its folder after the process that owns it", async () => {
    const pg = await startTestPg([]);
    try {
      const show = async (k: string) => (await pg.admin.query(`SHOW ${k}`)).rows[0][k] as string;
      expect(await show("fsync")).toBe("off");
      expect(await show("synchronous_commit")).toBe("off");
      expect(await show("full_page_writes")).toBe("off");
      expect(path.basename(pg.dataDir)).toMatch(new RegExp(`^yosched-pg-${process.pid}-[A-Za-z0-9]{6}$`));
    } finally {
      await pg.stop();
    }
    expect(existsSync(pg.dataDir)).toBe(false);
  }, 120_000);

  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    it(`a run killed with ${sig}: its database server stops and its folder is removed`, async () => {
      const tmp = privateTmp();
      const child = spawn(path.join(ROOT, "node_modules/.bin/tsx"), [path.join(__dirname, "fixtures/pg-harness-child.ts")],
        { cwd: ROOT, env: { ...process.env, TMPDIR: tmp }, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (b) => { out += String(b); });
      const exited = new Promise<void>((r) => child.on("exit", () => r()));
      expect(await until(() => out.includes("\n"), 90_000)).toBe(true);
      const { dataDir, postmaster } = JSON.parse(out.split("\n")[0]) as { dataDir: string; postmaster: number };
      expect(path.dirname(dataDir)).toBe(tmp);
      expect(alive(postmaster)).toBe(true);
      child.kill(sig);
      await Promise.race([exited, new Promise((r) => setTimeout(r, 30_000))]);
      expect(await until(() => !alive(postmaster), 30_000)).toBe(true);
      expect(await until(() => !existsSync(dataDir), 10_000)).toBe(true);
    }, 180_000);
  }
});

describe("card #785: the sweep at the start of a vitest run", () => {
  const sweep = async (dir: string) => (await import(path.join(ROOT, "scripts/sweep-test-pg.mjs"))).sweepTestPg(dir) as Promise<string[]>;
  const deadPid = async () => {
    const p = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
    await new Promise((r) => p.on("exit", r));
    return p.pid!;
  };

  it("removes only the folders whose owning process is gone, stopping a server still running in one; leaves live and unrelated folders", async () => {
    const tmp = privateTmp();
    const dead = await deadPid();
    const gone = path.join(tmp, `yosched-pg-${dead}-aaaaaa`);
    const goneServer = path.join(tmp, `yosched-pg-${dead}-bbbbbb`);
    const live = path.join(tmp, `yosched-pg-${process.pid}-cccccc`);
    const other = path.join(tmp, `other-pg-${dead}-dddddd`);
    for (const d of [gone, goneServer, live, other]) { mkdirSync(d); writeFileSync(path.join(d, "PG_VERSION"), "17\n"); }
    // A server left running in a dead run's folder (its command line names the folder after -D, as postgres's does).
    const server = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)", "--", "postgres", "-D", goneServer], { stdio: "ignore" });
    const serverExited = new Promise<void>((r) => server.on("exit", () => r()));
    writeFileSync(path.join(goneServer, "postmaster.pid"), `${server.pid}\n${goneServer}\n`);
    // A pid file naming a live process that is NOT this folder's server: never signaled.
    const bystander = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
    writeFileSync(path.join(gone, "postmaster.pid"), `${bystander.pid}\n${gone}\n`);
    try {
      const removed = await sweep(tmp);
      expect(removed.sort()).toEqual([path.basename(gone), path.basename(goneServer)].sort());
      await Promise.race([serverExited, new Promise((r) => setTimeout(r, 10_000))]);
      expect(alive(server.pid!)).toBe(false);
      expect(alive(bystander.pid!)).toBe(true);
      expect(existsSync(gone) || existsSync(goneServer)).toBe(false);
      expect(existsSync(live) && existsSync(other)).toBe(true);
    } finally {
      server.kill("SIGKILL");
      bystander.kill("SIGKILL");
    }
  }, 60_000);

  it("runs at the start of every vitest run (the global setup), and a sweep failure never stops the tests", () => {
    const setup = readFileSync(path.join(ROOT, "scripts/vitest-global-setup.mjs"), "utf8");
    expect(setup).toMatch(/import \{ sweepTestPg \} from "\.\/sweep-test-pg\.mjs";/);
    expect(setup).toMatch(/await sweepTestPg\(\)\.catch\(/);
  });

  it("an empty or missing temp folder: nothing to do", async () => {
    expect(await sweep(privateTmp())).toEqual([]);
    expect(await sweep(path.join(privateTmp(), "missing"))).toEqual([]);
  });
});

describe("card #785: the deploy's test step", () => {
  it("runs the tests under their own time limit inside the capped run, before anything is pushed", () => {
    const deploy = readFileSync(path.join(ROOT, "deploy.sh"), "utf8");
    const gate = deploy.split("\n").find((l) => /pnpm test:fast/.test(l) && !/^\s*#/.test(l)) ?? "";
    expect(gate).toMatch(/devbox-run-capped -- timeout --kill-after=\d+ \$\{?YOSCHED_TEST_TIMEOUT[^ ]*\}? pnpm test:fast \|\| \{/);
    expect(deploy).toMatch(/YOSCHED_TEST_TIMEOUT:-1800/);
    expect(deploy.indexOf("pnpm test:fast")).toBeLessThan(deploy.indexOf("git push"));
  });
});
