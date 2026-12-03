import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #612 S2a r1 (Codex CRITICAL 2): the first schedule's automatic backup also writes the
// logins backup (same name, same key, logins folder), before its own file; pruning removes both.
const st = vi.hoisted(() => ({ writes: [] as string[], removed: [] as string[] }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/write-gate", () => ({ writeGate: {} }));
vi.mock("@/lib/directory/schedules", () => ({ readySchedules: async () => [] }));
vi.mock("@/lib/schedule-context", () => ({ runInSchedule: async () => {} }));
vi.mock("../backup/service", () => ({
  backupDir: async () => "/b", directoryBackupDir: () => "/b/directory",
  directoryPayload: async () => ({ kind: "directory" }), snapshotPayload: async () => ({}),
}));
vi.mock("../backup/files", () => ({
  writeAtomic: async (dir: string, name: string) => { st.writes.push(`${dir}/${name}`); return name; },
  removeFiles: async (dir: string, names: string[]) => { st.removed.push(...names.map((n) => `${dir}/${n}`)); },
  cleanPartials: async () => {}, listBackupFolder: async () => [], findKeyFiles: async () => [],
}));
vi.mock("../backup/format", async (orig) => ({ ...(await orig<object>()), encodeAutoBackup: async (p: { kind?: string }) => Buffer.from(p.kind ?? "schedule") }));

import { jobDeps } from "../backup/auto-service";

beforeEach(() => { st.writes = []; st.removed = []; });

describe("automatic backups and the logins backup", () => {
  it("the first schedule's job writes the logins file first, then its own, and prunes both", async () => {
    const d = jobDeps({ withLogins: true });
    const bytes = await d.encode({} as never, { keyId: "k" } as never);
    await d.write("auto-x.yosched-backup", bytes);
    expect(st.writes).toEqual(["/b/directory/auto-x.yosched-backup", "/b/auto-x.yosched-backup"]);
    await d.remove(["auto-old.yosched-backup"]);
    expect(st.removed).toEqual(["/b/auto-old.yosched-backup", "/b/directory/auto-old.yosched-backup"]);
  });

  it("another schedule's job writes only its own file", async () => {
    const d = jobDeps();
    await d.write("auto-x.yosched-backup", await d.encode({} as never, { keyId: "k" } as never));
    expect(st.writes).toEqual(["/b/auto-x.yosched-backup"]);
  });
});
