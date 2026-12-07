import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #612 S2a r1 wrote the logins backup from the first schedule's automatic job. Card #753 slice A
// moved it to the server's own job (src/lib/backup/server-auto.ts): every schedule's job, the first
// one's included, writes only its own file and prunes only its own folder.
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
vi.mock("../backup/format", async (orig) => ({ ...(await orig<object>()), encodeAutoBackup: async (p: { kind?: string }) => Buffer.from(p.kind ?? "schedule"), encodeMultiKeyBackup: async (p: { kind?: string }) => Buffer.from(p.kind ?? "schedule") }));

import { jobDeps } from "../backup/auto-service";

beforeEach(() => { st.writes = []; st.removed = []; });

describe("a schedule's automatic backup", () => {
  it("writes only its own file and prunes only its own folder (the first schedule's included)", async () => {
    // An older caller's option is ignored: the logins backup is the server's job now.
    const d = (jobDeps as (o?: unknown) => ReturnType<typeof jobDeps>)({ withLogins: true });
    await d.write("auto-x.yosched-backup", await d.encode({} as never, [{ keyId: "k" }] as never));
    expect(st.writes).toEqual(["/b/auto-x.yosched-backup"]);
    await d.remove(["auto-old.yosched-backup"]);
    expect(st.removed).toEqual(["/b/auto-old.yosched-backup"]);
  });
});
