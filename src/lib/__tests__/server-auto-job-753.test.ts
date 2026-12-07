import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #753 slice A: the automatic server (logins) backup is the server's own job: its own settings, key,
// time zone and retention (yosched_dir.server_backup_settings), its own folder (the logins folder), and it
// runs before the schedules' jobs, each failure isolated from the others.
const st = vi.hoisted(() => ({ writes: [] as string[], removed: [] as string[], listed: [] as string[], order: [] as string[], serverFails: false, scheduleFails: false, held: null as string | null }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/directory/schedules", () => ({ readySchedules: async () => [{ id: "s1", slug: "one", schemaName: "public" }, { id: "s2", slug: "two", schemaName: "s_s2" }] }));
vi.mock("@/lib/schedule-context", () => ({
  runInSchedule: async (s: { id: string }, fn: () => Promise<unknown>) => {
    st.order.push(`schedule ${s.id}`);
    if (st.scheduleFails) throw new Error("schedule broke");
    return fn();
  },
}));
vi.mock("../backup/service", () => ({
  backupDir: async () => "/b", directoryBackupDir: () => "/b/directory",
  directoryPayload: async () => ({ kind: "directory" }), snapshotPayload: async () => ({}),
}));
vi.mock("../backup/files", () => ({
  writeAtomic: async (dir: string, name: string) => { st.writes.push(`${dir}/${name}`); return name; },
  removeFiles: async (dir: string, names: string[]) => { st.removed.push(...names.map((n) => `${dir}/${n}`)); },
  cleanPartials: async (dir: string) => { st.listed.push(`clean ${dir}`); },
  listBackupFolder: async (dir: string) => { st.listed.push(dir); return []; }, findKeyFiles: async () => [],
}));
vi.mock("../backup/server-backup", () => ({ buildServerBackup: async () => ({ kind: "server-backup" }), encodeServerBackup: (f: () => Promise<Buffer>) => f() }));
vi.mock("../backup/format", async (orig) => ({ ...(await orig<object>()), encodeAutoBackup: async (p: { kind?: string }) => Buffer.from(p.kind ?? "schedule") }));
vi.mock("../backup/auto-job", async (orig) => {
  const real = await orig<typeof import("../backup/auto-job")>();
  return {
    ...real,
    autoTick: async (_deps: unknown, key: string) => {
      if (key === "@server") {
        st.order.push("server");
        if (st.serverFails) throw new Error("server broke");
        return "not-due";
      }
      st.order.push(`tick ${key}`);
      return "not-due";
    },
  };
});

beforeEach(() => { Object.assign(st, { writes: [], removed: [], listed: [], order: [], serverFails: false, scheduleFails: false, held: null }); });

describe("the server's automatic backup job", () => {
  it("writes, lists, prunes and cleans only the logins folder, holding the directory gate shared", async () => {
    const { serverJobDeps } = await import("../backup/server-auto");
    const { gateFor, DIRECTORY_GATE } = await import("@/lib/write-gate");
    const d = serverJobDeps();
    await d.exclusive(async () => { st.held = gateFor(DIRECTORY_GATE).holding(); });
    expect(st.held).toBe("shared");
    const bytes = await d.encode(await d.buildPayload(), [{ keyId: "k" }] as never);
    expect(bytes.toString()).toBe("server-backup"); // card #753 E1: the server file, not the logins file
    await d.write("auto-x.yosched-backup", bytes);
    await d.list();
    await d.remove(["auto-old.yosched-backup"]);
    await d.cleanPartials();
    expect(st.writes).toEqual(["/b/directory/auto-x.yosched-backup"]);
    expect(st.removed).toEqual(["/b/directory/auto-old.yosched-backup"]);
    expect(st.listed).toEqual(["/b/directory", "clean /b/directory"]);
  });

  it("runs before every schedule's job; a failure of either never stops the other", async () => {
    const { tickEverySchedule } = await import("../backup/auto-service");
    await tickEverySchedule();
    expect(st.order).toEqual(["server", "schedule s1", "tick s1", "schedule s2", "tick s2"]);

    st.order = []; st.serverFails = true;
    await tickEverySchedule();
    expect(st.order).toEqual(["server", "schedule s1", "tick s1", "schedule s2", "tick s2"]);

    st.order = []; st.serverFails = false; st.scheduleFails = true;
    await tickEverySchedule();
    expect(st.order).toEqual(["server", "schedule s1", "schedule s2"]);
  });
});
