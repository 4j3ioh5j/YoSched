import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// Card #612 S2c: restoreDirectory holds the exclusive gate of EVERY ready schedule (a request on
// any schedule finishes first), writes the safety copy in the logins folder, and prunes old
// safety copies there, never the one just made.
const st = vi.hoisted(() => ({ held: [] as string[], replaced: 0, kind: "directory" }));
// Card #683: the schedule list is forgotten after the restore.
const forgets = vi.hoisted(() => ({ n: 0 }));
vi.mock("@/lib/directory/schedules", () => {
  const ready = async () => [{ id: "sb", schemaName: "s_b", status: "ready" }, { id: "sa", schemaName: "public", status: "ready" }];
  return { readySchedules: ready, freshReadySchedules: ready, forgetScheduleList: () => { forgets.n++; } };
});
vi.mock("@/lib/backup/format", async (orig) => ({ ...(await orig<object>()), decodeBackup: async () => ({ kind: st.kind }), encodeBackup: async () => Buffer.from("safety") }));
vi.mock("@/lib/directory/client", () => ({
  dirPrisma: () => ({
    $transaction: async (fn: (tx: unknown) => unknown) => fn({ $queryRawUnsafe: async () => [], $executeRawUnsafe: async () => 0 }),
    $queryRawUnsafe: async () => [{ k: 1 }],
  }),
}));
vi.mock("@/lib/backup/directory-restore", async () => {
  const { gateFor } = await import("@/lib/write-gate");
  return {
    NO_USABLE_ADMIN: "x",
    replaceDirectory: async (_db: unknown, _p: unknown, _s: unknown, o: { writeSafety: (p: unknown) => Promise<string> }) => {
      st.held = ["sa", "sb"].filter((id) => gateFor(id).holding() === "exclusive");
      st.replaced++;
      const safetyFile = await o.writeSafety({});
      return { logins: 1, linksSet: 0, unlinked: 0, skippedLinks: 0, safetyFile };
    },
  };
});

let root: string;
const saved = process.env.YOSCHED_BACKUP_DIR;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "ys-dirrestore-"));
  process.env.YOSCHED_BACKUP_DIR = root;
  mkdirSync(path.join(root, "directory"));
  writeFileSync(path.join(root, "directory", "pre-restore-2020-01-01T00-00-00-000Z.yosched-backup"), "old");
  writeFileSync(path.join(root, "directory", "pre-restore-2020-01-02T00-00-00-000Z.yosched-backup.partial"), "half");
});
afterAll(() => {
  if (saved === undefined) delete process.env.YOSCHED_BACKUP_DIR; else process.env.YOSCHED_BACKUP_DIR = saved;
  rmSync(root, { recursive: true, force: true });
});

describe("restoreDirectory", () => {
  it("waits for a request on any schedule, then holds every schedule's gate; prunes old safety copies, keeps the new one", async () => {
    const { gateFor } = await import("@/lib/write-gate");
    const { restoreDirectory } = await import("@/lib/backup/service");
    let release!: () => void;
    const request = gateFor("sb").shared(() => new Promise<void>((r) => { release = r; }));
    const restore = restoreDirectory(Buffer.from("x"), "pass", null, { loginId: "lcaller", sv: 1, ep: "e" });
    await new Promise((r) => setTimeout(r, 50));
    expect(st.replaced).toBe(0); // the request on schedule sb is still running
    release();
    await request;
    const r = await restore;
    expect(st.replaced).toBe(1);
    expect(st.held).toEqual(["sa", "sb"]);
    expect(forgets.n).toBeGreaterThan(0);
    const files = readdirSync(path.join(root, "directory"));
    expect(files).toEqual([r.safetyFile]); // keep 1: the old copy and the half-written one are gone
    expect(r.safetyFile).toMatch(/^pre-restore-.*\.yosched-backup$/);
  });

  it("refuses a schedule backup before taking any gate", async () => {
    const { restoreDirectory } = await import("@/lib/backup/service");
    st.kind = "schedule";
    await expect(restoreDirectory(Buffer.from("x"), "pass", null, { loginId: "lcaller", sv: 1, ep: "e" })).rejects.toThrow(/schedule backup, not a logins backup/);
    st.kind = "directory";
  });
});
