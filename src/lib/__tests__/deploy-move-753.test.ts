import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Card #753 slice C2: deploy.sh's part that runs on the server (its REMOTE block), run for real with bash, with a
// private HOME and stubs first on PATH for every command that would reach the server: git, pnpm, npx, sudo,
// systemctl, ss, curl, ln, sleep. The restart is ONE supervised systemd job (the move script) whatever happens; the
// deploy then always waits for the app's listener, and says what the move's exit code means.

const ROOT = path.resolve(__dirname, "../../..");
const DEPLOY = readFileSync(path.join(ROOT, "deploy.sh"), "utf8");
const REMOTE = (() => {
  const start = DEPLOY.indexOf(`"bash -s" << 'REMOTE'\n`);
  const end = DEPLOY.indexOf("\nREMOTE", start + 1);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  return DEPLOY.slice(DEPLOY.indexOf("\n", start) + 1, end + 1);
})();

let dir: string, home: string, stubs: string, log: string;
const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter(Boolean) : []);
const set = (name: string, value: string) => writeFileSync(path.join(dir, name), value);

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "deploy-move-753-"));
  home = path.join(dir, "home");
  stubs = path.join(dir, "stubs");
  log = path.join(dir, "log");
  mkdirSync(path.join(home, "YoSched", "scripts"), { recursive: true });
  mkdirSync(stubs);
  writeFileSync(path.join(home, "YoSched", "scripts", "ensure-service-host.sh"), "exit 0\n");
  writeFileSync(path.join(home, "YoSched", "scripts", "check-company-moves.sh"), "exit 0\n"); // card #613 3a: the rollback guard passes
  // Card #613 s4: after its pull, the REMOTE block runs the checkout's scripts/server-update.sh (the real one).
  copyFileSync(path.join(ROOT, "scripts", "server-update.sh"), path.join(home, "YoSched", "scripts", "server-update.sh"));
  const stub = (name: string, body: string) => {
    const f = path.join(stubs, name);
    writeFileSync(f, `#!/bin/bash\nLOG='${log}'\nDIR='${dir}'\n${body}\n`);
    chmodSync(f, 0o755);
  };
  for (const n of ["git", "npx", "ln", "systemctl", "node"]) stub(n, `echo "${n} $*" >> "$LOG"; exit 0`);
  stub("sleep", `exit 0`);
  // sudo: logs each argument in brackets. The systemd job "starts the app" (the listener appears) unless
  // no-listen is set, and exits with the code in job-rc.
  stub("sudo", `{ printf 'sudo'; printf ' [%s]' "$@"; echo; } >> "$LOG"
if [ "$2" = systemd-run ]; then
  # --pipe hands the job this shell's stdin: on the server that is the rest of the deploy script (bash -s).
  cat > "$DIR/job-stdin"
  [ -f "$DIR/no-listen" ] || touch "$DIR/listening"
  exit "$(cat "$DIR/job-rc" 2>/dev/null || echo 0)"
fi
exit 0`);
  stub("ss", `[ -f "$DIR/listening" ] && echo "LISTEN 0      511        127.0.0.1:3000      0.0.0.0:*"; exit 0`);
  stub("curl", `for a in "$@"; do u="$a"; done
case "$u" in */yosched/login) echo -n 200 ;; *) echo -n 404 ;; esac`);
  // pnpm: logs; first-storage prints a line of noise and the word in the storage file (none: it fails).
  stub("pnpm", `echo "pnpm $*" >> "$LOG"
case "$*" in *first-storage*)
  [ -f "$DIR/storage" ] || exit 1
  echo "[dotenv] some banner"; echo "first-storage=$(cat "$DIR/storage")" ;;
esac
exit 0`);
});
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

function deploy() {
  const r = spawnSync("bash", ["-s"], { input: REMOTE, cwd: "/", encoding: "utf8", timeout: 60_000, env: { HOME: home, PATH: `${stubs}:/usr/bin:/bin` } as unknown as NodeJS.ProcessEnv });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
const job = () => lines().filter((l) => l.startsWith("sudo [-n] [systemd-run]"));

describe("card #753 C2: deploy.sh restarts the app through the one supervised move job", () => {
  it("the job: systemd-run, waits, its own unit, the repo as working folder, ExecStopPost starts the app; the script gets the repo, the deploy user and a PATH with pnpm and node", () => {
    const r = deploy();
    expect(r.code, r.out).toBe(0);
    const user = spawnSync("id", ["-un"], { encoding: "utf8" }).stdout.trim();
    expect(job()).toEqual([`sudo [-n] [systemd-run] [--unit=yosched-move-first] [--collect] [--wait] [--pipe] [--quiet] [--working-directory=${home}/YoSched] [-p] [ExecStopPost=/usr/bin/systemctl start yosched-app] [/bin/bash] [${home}/YoSched/scripts/move-first-schedule.sh] [${home}/YoSched] [${user}] [${stubs}:${stubs}:/usr/bin:/bin]`]);
    expect(r.out).toContain("==> Deploy successful");
    // The job reads nothing of the deploy script (bash -s reads it from stdin; the job gets /dev/null).
    expect(readFileSync(path.join(dir, "job-stdin"), "utf8")).toBe("");
    // Nothing else restarts the app, and the manual's permission backfill is gone.
    expect(lines().filter((l) => /restart/.test(l))).toEqual([]);
    expect(DEPLOY).not.toMatch(/systemctl restart/);
    expect(DEPLOY).not.toMatch(/backfill:manual-permission/);
    // The job runs after the schedules' migrations and checks, and before the pass for schedules made meanwhile.
    const l = lines();
    const jobAt = l.findIndex((x) => x.startsWith("sudo [-n] [systemd-run]"));
    expect(l.slice(0, jobAt).filter((x) => x === "pnpm run deploy:schedules check")).toHaveLength(2);
    expect(l.slice(0, jobAt)).toContain("npx prisma migrate deploy");
    expect(l.slice(jobAt)).toContain("pnpm run deploy:schedules migrate-others");
  });

  it.each([
    [10, null, "deploy incomplete: the first schedule was not moved; nothing changed; run the deploy again"],
    [11, null, "deploy incomplete: the first schedule moved; some of its backup files are still in the old folder; run the deploy again to finish"],
    [12, "moved", "deploy incomplete: the move ended with code 12 after the first schedule moved; run the deploy again to finish its backup files"],
    [12, "public", "deploy incomplete: the move ended with code 12 before the first schedule moved; nothing changed; run the deploy again"],
    [12, null, "deploy incomplete: the move ended with code 12 and the first schedule's storage couldn't be read; check where it is before running the deploy again"],
    [137, "moved", "deploy incomplete: the move ended with code 137 after the first schedule moved; run the deploy again to finish its backup files"],
    [1, "other", "deploy incomplete: the move ended with code 1 and the first schedule's storage couldn't be read; check where it is before running the deploy again"],
  ])("the job's code %i (storage %s): the app is checked and the later passes run, then the deploy fails saying so", (rc, storage, msg) => {
    set("job-rc", String(rc));
    if (storage) set("storage", storage);
    const r = deploy();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain(`==> WARNING: ${msg}`);
    expect(r.out).toContain(`==> ABORT: ${msg}`);
    expect(r.out).not.toContain("Deploy successful");
    const l = lines();
    const jobAt = l.findIndex((x) => x.startsWith("sudo [-n] [systemd-run]"));
    expect(l.slice(jobAt)).toContain("pnpm run deploy:schedules migrate-others"); // schedules made during the deploy
    expect(l.some((x) => /first-storage/.test(x))).toBe(rc !== 10 && rc !== 11);
  });

  it("the app isn't listening after the job (whatever its code): the deploy fails after waiting for it, saying so", () => {
    set("no-listen", "");
    let r = deploy();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("==> ABORT: the app is not listening on 127.0.0.1:3000");
    set("job-rc", "10");
    r = deploy();
    expect(r.code, r.out).toBe(1);
    expect(r.out).toContain("==> WARNING: deploy incomplete: the first schedule was not moved");
    expect(r.out).toContain("==> ABORT: the app is not listening on 127.0.0.1:3000");
  });
});
