// Card #785: a test run killed outright (SIGKILL, a cap, a lost window) leaves its throwaway database folder in the
// temp folder, and sometimes the server still running in it. Every vitest run starts by removing the folders whose
// owning process is gone. A folder is named yosched-pg-<owner pid>-XXXXXX by src/lib/__tests__/pg-harness.ts.
// Only a server whose command line names exactly that folder after -D is ever signaled; a folder whose server does
// not stop is left alone (never removed under a running server).
import { readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const NAME = /^yosched-pg-(\d+)-[A-Za-z0-9]{6}$/;

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e?.code === "EPERM"; }
}

/** True when /proc/<pid>/cmdline holds "-D" followed by exactly `folder`. */
function serverOf(pid, folder) {
  let args;
  try { args = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"); } catch { return false; }
  for (let i = 0; i + 1 < args.length; i++) if (args[i] === "-D" && path.resolve(args[i + 1]) === folder) return true;
  return false;
}

async function gone(pid, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (!alive(pid)) return true; await new Promise((r) => setTimeout(r, 100)); }
  return !alive(pid);
}

/** Remove the dead runs' database folders in `dir`; returns the names removed. */
export async function sweepTestPg(dir = tmpdir()) {
  let names;
  try { names = readdirSync(dir); } catch { return []; }
  const removed = [];
  for (const name of names) {
    const m = NAME.exec(name);
    if (!m || alive(Number(m[1]))) continue;
    const folder = path.resolve(dir, name);
    let server = NaN;
    try { server = Number(readFileSync(path.join(folder, "postmaster.pid"), "utf8").split("\n")[0]); } catch { /* no server file: nothing running */ }
    if (alive(server) && serverOf(server, folder)) {
      try { process.kill(server, "SIGQUIT"); } catch { /* exited meanwhile */ }
      if (!(await gone(server, 10_000))) continue;
    }
    try { rmSync(folder, { recursive: true, force: true }); removed.push(name); } catch { /* left for the next run */ }
  }
  return removed;
}
