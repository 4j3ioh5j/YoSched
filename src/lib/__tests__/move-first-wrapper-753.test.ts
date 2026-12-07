import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Card #753 slice C: scripts/move-first-schedule.sh, the job deploy.sh (slice C2) runs under systemd to stop
// the app, move the first schedule and start the app again. Run for real, the way a system unit runs it:
// from /, with an empty environment (env -i) and a minimal PATH. Stubs stand in for systemctl and runuser
// (first on that PATH; they log what they were asked); pnpm is ONLY on the PATH given as the script's
// argument, as on the server, where a unit's PATH has no pnpm. Everything lives in a private folder.

const SCRIPT = path.resolve(__dirname, "../../../scripts/move-first-schedule.sh");
let dir: string, repo: string, stubs: string, tools: string, log: string;

const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
const setMode = (name: string, value: string) => writeFileSync(path.join(dir, name), value);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "move-wrap-753-"));
  repo = path.join(dir, "repo");
  stubs = path.join(dir, "stubs");
  tools = path.join(dir, "tools");
  log = path.join(dir, "log");
  for (const d of [repo, stubs, tools]) mkdirSync(d);
  writeFileSync(path.join(repo, "package.json"), "{}\n");
  writeFileSync(path.join(repo, ".env"), "PORT=3000\n");
  const stub = (where: string, name: string, body: string) => {
    const f = path.join(where, name);
    writeFileSync(f, `#!/bin/bash\nLOG='${log}'\nDIR='${dir}'\n${body}\n`);
    chmodSync(f, 0o755);
  };
  // systemctl: logs; "stop" can be made to fail or to take a moment (stop-mode file).
  stub(stubs, "systemctl", `echo "systemctl $*" >> "$LOG"
if [ "$1" = stop ] && [ -f "$DIR/stop-mode" ]; then
  m=$(cat "$DIR/stop-mode")
  if [ "$m" = fail ]; then exit 1; fi
  if [ "$m" = slow ]; then touch "$DIR/stopping"; sleep 2; fi
fi
exit 0`);
  // runuser -u <user> -- <command…>: logs the user and the folder, then runs the command.
  stub(stubs, "runuser", `echo "runuser $1 $2 cwd=$(pwd)" >> "$LOG"
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do shift; done
shift
exec "$@"`);
  // pnpm: logs its arguments, folder and PATH; exits with the code in pnpm-mode, or ("slow") runs until a
  // TERM, which it answers like the move rolling back (10).
  stub(tools, "pnpm", `echo "pnpm $* cwd=$(pwd) path=$PATH" >> "$LOG"
m=$(cat "$DIR/pnpm-mode" 2>/dev/null || echo 0)
if [ "$m" = slow ]; then
  trap 'echo "pnpm got TERM" >> "$LOG"; exit 10' TERM
  touch "$DIR/moving"
  for _ in $(seq 1 300); do sleep 0.1; done
  echo "pnpm finished untouched" >> "$LOG"
  exit 0
fi
echo "pnpm ended $m" >> "$LOG"
exit "$m"`);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

const ENV_PATH = () => `${stubs}:/usr/bin:/bin`;
const ARGS = () => [repo, "user-1", `${tools}:/usr/bin:/bin`];

function run(args: string[] = ARGS()) {
  const r = spawnSync("env", ["-i", `PATH=${ENV_PATH()}`, "bash", SCRIPT, ...args], { cwd: "/", encoding: "utf8", timeout: 60_000 });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

function runAsync(args: string[] = ARGS()) {
  const p = spawn("env", ["-i", `PATH=${ENV_PATH()}`, "bash", SCRIPT, ...args], { cwd: "/", stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  p.stdout.on("data", (d) => { out += d; });
  p.stderr.on("data", (d) => { out += d; });
  const done = new Promise<{ code: number | null; out: string }>((resolve) => p.on("close", (code) => resolve({ code, out })));
  return { p, done };
}

async function until(file: string) {
  for (let i = 0; i < 200 && !existsSync(file); i++) await new Promise((r) => setTimeout(r, 50));
  expect(existsSync(file), file).toBe(true);
}

describe("card #753 slice C: the supervised move script", () => {
  it("passes bash -n", () => {
    execFileSync("bash", ["-n", SCRIPT]);
  });

  it("from / with an empty environment: stops the app, runs the move as the deploy user in the repo with the given PATH, starts the app; exit 0", () => {
    const r = run();
    expect(r.code, r.out).toBe(0);
    const l = lines();
    expect(l[0]).toBe("systemctl stop yosched-app");
    expect(l[1]).toBe(`runuser -u user-1 cwd=${repo}`);
    expect(l[2]).toBe(`pnpm run deploy:schedules move-first cwd=${repo} path=${tools}:/usr/bin:/bin`);
    expect(l[3]).toBe("pnpm ended 0");
    expect(l[4]).toBe("systemctl start yosched-app");
    expect(l).toHaveLength(5);
  });

  it.each([10, 11, 1])("the move's exit %i passes through, and the app is started again", (code) => {
    setMode("pnpm-mode", String(code));
    const r = run();
    expect(r.code, r.out).toBe(code);
    expect(lines().slice(-2)).toEqual([`pnpm ended ${code}`, "systemctl start yosched-app"]);
  });

  it("a TERM mid-move is passed to the move, which ends first; then the app starts; its code passes through", async () => {
    setMode("pnpm-mode", "slow");
    const { p, done } = runAsync();
    await until(path.join(dir, "moving"));
    p.kill("SIGTERM"); // env execs bash, so this is the script
    const r = await done;
    expect(r.code, r.out).toBe(10);
    const l = lines();
    expect(l).toContain("pnpm got TERM");
    expect(l).not.toContain("pnpm finished untouched");
    expect(l.indexOf("pnpm got TERM")).toBeLessThan(l.indexOf("systemctl start yosched-app"));
    expect(l.at(-1)).toBe("systemctl start yosched-app");
  }, 60_000);

  it("a TERM before the move started: exit 10, the move never runs, the app is started", async () => {
    setMode("stop-mode", "slow");
    const { p, done } = runAsync();
    await until(path.join(dir, "stopping"));
    p.kill("SIGTERM");
    const r = await done;
    expect(r.code, r.out).toBe(10);
    expect(lines().some((x) => x.startsWith("pnpm") || x.startsWith("runuser"))).toBe(false);
    expect(lines().at(-1)).toBe("systemctl start yosched-app");
  }, 60_000);

  it("the app can't be stopped: exit 10, no move, the app is started", () => {
    setMode("stop-mode", "fail");
    const r = run();
    expect(r.code, r.out).toBe(10);
    expect(lines()).toEqual(["systemctl stop yosched-app", "systemctl start yosched-app"]);
  });

  it.each([
    ["no arguments", () => []],
    ["no deploy user", () => [repo]],
    ["no PATH for pnpm", () => [repo, "user-1"]],
    ["a repo folder that doesn't exist", () => [path.join(dir, "gone"), "user-1", `${tools}:/usr/bin:/bin`]],
    ["a PATH without pnpm", () => [repo, "user-1", "/usr/bin:/bin"]],
  ])("%s: exit 10 before anything is stopped; the app is started", (_name, args) => {
    const r = run(args());
    expect(r.code, r.out).toBe(10);
    expect(r.out).toMatch(/nothing was moved/);
    expect(lines()).toEqual(["systemctl start yosched-app"]);
  });

  it.each(["package.json", ".env"])("a repo without %s: exit 10 before anything is stopped", (f) => {
    rmSync(path.join(repo, f));
    const r = run();
    expect(r.code, r.out).toBe(10);
    expect(r.out).toContain(`no ${f}`);
    expect(lines()).toEqual(["systemctl start yosched-app"]);
  });
});
