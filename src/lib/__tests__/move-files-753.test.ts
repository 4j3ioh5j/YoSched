import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { existsSync, link, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import { moveRootBackupFiles } from "../deploy/move-first-schedule";
import { FIRST_SCHEDULE_ID } from "../directory/first-schedule";

// Card #753 slice C2 (review warning on C1): the first schedule's backup files move from the root of the backup
// folder into schedules/<id>/. A file of the same name already there is never replaced: both are kept, the moved
// one under a name that says so. A private folder per test.

// A file system without hard links: link() refuses with EPERM while `noLinks.on` is set.
const noLinks = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs/promises", async (orig) => {
  const real = await orig<typeof import("node:fs/promises")>();
  return { ...real, link: async (a: string, b: string) => {
    if (noLinks.on) throw Object.assign(new Error("EPERM: operation not permitted, link"), { code: "EPERM" });
    return real.link(a, b);
  } };
});

let root: string, dest: string;
const AUTO = "YoSched auto 2026-12-01 0300 UTC.yosched-backup";
const SAFETY = "pre-restore-2026-12-01T03-00-00Z.yosched-backup";

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "move-files-753-"));
  dest = path.join(root, "schedules", FIRST_SCHEDULE_ID);
});
afterEach(() => { noLinks.on = false; rmSync(root, { recursive: true, force: true }); });

const put = (dir: string, name: string, body: string) => { mkdirSync(dir, { recursive: true }); writeFileSync(path.join(dir, name), body, { mode: 0o600 }); };
const read = (dir: string, name: string) => readFileSync(path.join(dir, name), "utf8");

describe("card #753 C2: moving the first schedule's backup files never replaces one", () => {
  it("moves YoSched's files and partials; directory/, the setup code and other files stay", async () => {
    put(root, AUTO, "a");
    put(root, SAFETY, "s");
    put(root, `${AUTO}.partial`, "p");
    put(root, "notes.txt", "n");
    put(path.join(root, "directory"), "x.yosched-backup", "d");
    const r = await moveRootBackupFiles(root);
    expect(r).toEqual({ moved: 3, left: [] });
    expect(readdirSync(dest).sort()).toEqual([AUTO, `${AUTO}.partial`, SAFETY].sort());
    expect(read(dest, AUTO)).toBe("a");
    expect(existsSync(path.join(root, "notes.txt"))).toBe(true);
    expect(read(path.join(root, "directory"), "x.yosched-backup")).toBe("d");
    expect(statSync(path.join(dest, AUTO)).mode & 0o777).toBe(0o600);
  });

  it("a same-name file already in the folder is kept; the moved one is kept beside it as '(moved N)'", async () => {
    put(dest, AUTO, "already there");
    put(dest, `${AUTO.replace(".yosched-backup", " (moved 1).yosched-backup")}`, "an earlier conflict");
    put(dest, `${SAFETY}.partial`, "old partial");
    put(root, AUTO, "from the root");
    put(root, `${SAFETY}.partial`, "root partial");
    const r = await moveRootBackupFiles(root);
    expect(r).toEqual({ moved: 2, left: [] });
    expect(read(dest, AUTO)).toBe("already there");
    expect(read(dest, AUTO.replace(".yosched-backup", " (moved 1).yosched-backup"))).toBe("an earlier conflict");
    expect(read(dest, AUTO.replace(".yosched-backup", " (moved 2).yosched-backup"))).toBe("from the root");
    expect(read(dest, `${SAFETY}.partial`)).toBe("old partial");
    expect(read(dest, SAFETY.replace(".yosched-backup", " (moved 1).yosched-backup.partial"))).toBe("root partial");
    expect(readdirSync(root).filter((n) => n.endsWith(".yosched-backup") || n.endsWith(".partial"))).toEqual([]);
  });

  it("where hard links can't be made: still never replaces a file", async () => {
    noLinks.on = true;
    put(dest, AUTO, "already there");
    put(root, AUTO, "from the root");
    put(root, SAFETY, "s");
    const r = await moveRootBackupFiles(root);
    expect(r).toEqual({ moved: 2, left: [] });
    expect(read(dest, AUTO)).toBe("already there");
    expect(read(dest, AUTO.replace(".yosched-backup", " (moved 1).yosched-backup"))).toBe("from the root");
    expect(read(dest, SAFETY)).toBe("s");
  });

  it("a run stopped after placing a file but before removing it from the root finishes without a copy", async () => {
    put(root, AUTO, "a");
    mkdirSync(dest, { recursive: true });
    await promisify(link)(path.join(root, AUTO), path.join(dest, AUTO)); // the same file under both names
    const r = await moveRootBackupFiles(root);
    expect(r).toEqual({ moved: 1, left: [] });
    expect(readdirSync(dest)).toEqual([AUTO]);
    expect(existsSync(path.join(root, AUTO))).toBe(false);
  });

  it("no backup folder, or nothing to move: nothing happens", async () => {
    expect(await moveRootBackupFiles(path.join(root, "gone"))).toEqual({ moved: 0, left: [] });
    expect(await moveRootBackupFiles(root)).toEqual({ moved: 0, left: [] });
    expect(existsSync(dest)).toBe(false);
  });
});
