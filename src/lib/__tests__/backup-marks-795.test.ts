import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #795 (the owner: "make any backup count"): every file that holds a schedule's data marks that schedule's
// backup_status.lastBackupAt, so its Backup due reminder counts it. Real Postgres (a private embedded server;
// never the live one).

const st = vi.hoisted(() => ({ file: null as unknown }));
vi.mock("../backup/server-backup", async (orig) => ({
  ...(await orig<object>()),
  buildServerBackup: async () => st.file,
}));

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const T = 120_000;
const CO = "cco00000000000000000000co";
const A = "sa00000000000000000000aa"; // ready
const B = "sb00000000000000000000bb"; // ready
const C = "sc00000000000000000000cc"; // provisioning
const D = "sd00000000000000000000dd"; // erased
const schemaOf = (id: string) => `s_${id}`;
const last = async (id: string): Promise<Date | null> => {
  const r = await q(`SELECT "lastBackupAt" FROM "${schemaOf(id)}"."backup_status" WHERE "id" = 'default'`);
  return r.rows[0]?.lastBackupAt ?? null;
};
const t = (iso: string) => new Date(iso);

beforeAll(async () => {
  pg = await startTestPg(["public", schemaOf(A), schemaOf(B), schemaOf(C), schemaOf(D)]);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ($1, 'co', 'Co', 'active', now())`, [CO]);
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "deletedAt", "erasedAt", "updatedAt") VALUES
    ($1, $5, 'a', 'A', 's_' || $1, 'ready', NULL, NULL, now()),
    ($2, $5, 'b', 'B', 's_' || $2, 'ready', NULL, NULL, now()),
    ($3, $5, 'c', 'C', 's_' || $3, 'provisioning', NULL, NULL, now()),
    ($4, $5, 'd', 'D', 's_' || $4, 'erased', now(), now(), now())`, [A, B, C, D, CO]);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
});
beforeEach(async () => {
  for (const id of [A, B, C, D]) await q(`DELETE FROM "${schemaOf(id)}"."backup_status"`);
});

describe("markSchedulesBackedUp", () => {
  it("creates the missing row, and only moves the time forward", async () => {
    const { markSchedulesBackedUp } = await import("../backup/backup-marks");
    expect(await last(A)).toBeNull();
    expect(await markSchedulesBackedUp([{ scheduleId: A, at: t("2026-12-07T01:00:00Z") }], () => {})).toBe(1);
    expect((await last(A))?.toISOString()).toBe("2026-12-07T01:00:00.000Z");
    // An older file (or a slower download that started earlier) never moves it back.
    await markSchedulesBackedUp([{ scheduleId: A, at: t("2026-12-06T01:00:00Z") }], () => {});
    expect((await last(A))?.toISOString()).toBe("2026-12-07T01:00:00.000Z");
    await markSchedulesBackedUp([{ scheduleId: A, at: t("2026-12-08T01:00:00Z") }], () => {});
    expect((await last(A))?.toISOString()).toBe("2026-12-08T01:00:00.000Z");
    // A row whose time is unset (NULL) takes the mark.
    await q(`UPDATE "${schemaOf(B)}"."backup_status" SET "lastBackupAt" = NULL`);
    await q(`INSERT INTO "${schemaOf(B)}"."backup_status" ("id", "updatedAt") VALUES ('default', now()) ON CONFLICT DO NOTHING`);
    await markSchedulesBackedUp([{ scheduleId: B, at: t("2026-12-07T02:00:00Z") }], () => {});
    expect((await last(B))?.toISOString()).toBe("2026-12-07T02:00:00.000Z");
  }, T);

  it("skips schedules that are not ready, erased or unknown, and bad marks", async () => {
    const { markSchedulesBackedUp } = await import("../backup/backup-marks");
    const at = t("2026-12-07T03:00:00Z");
    const n = await markSchedulesBackedUp([
      { scheduleId: C, at }, { scheduleId: D, at }, { scheduleId: "snotthere000000000000000", at },
      { scheduleId: B, at: new Date("not a date") }, { scheduleId: A, at },
    ], () => {});
    expect(n).toBe(1);
    expect(await last(A)).not.toBeNull();
    expect(await last(B)).toBeNull();
    expect(await last(C)).toBeNull();
    expect(await last(D)).toBeNull();
    expect(await markSchedulesBackedUp([], () => {})).toBe(0);
  }, T);

  it("a broken schedule is logged and skipped; the others are still marked; it never throws", async () => {
    const { markSchedulesBackedUp } = await import("../backup/backup-marks");
    const logs: string[] = [];
    await q(`ALTER TABLE "${schemaOf(A)}"."backup_status" RENAME TO "backup_status_gone"`);
    try {
      const n = await markSchedulesBackedUp([{ scheduleId: A, at: t("2026-12-07T04:00:00Z") }, { scheduleId: B, at: t("2026-12-07T04:00:00Z") }], (m) => logs.push(m));
      expect(n).toBe(1);
      expect((await last(B))?.toISOString()).toBe("2026-12-07T04:00:00.000Z");
      expect(logs.some((m) => m.includes(A) && m.includes("Backup due"))).toBe(true);
    } finally {
      await q(`ALTER TABLE "${schemaOf(A)}"."backup_status_gone" RENAME TO "backup_status"`);
    }
  }, T);

  it("a busy row never holds the caller past the bound", async () => {
    const { markSchedulesBackedUp, MARK_TIMEOUT_MS } = await import("../backup/backup-marks");
    await q(`INSERT INTO "${schemaOf(A)}"."backup_status" ("id", "updatedAt") VALUES ('default', now())`);
    const holder = pg.newClient();
    await holder.connect();
    await holder.query(`BEGIN; LOCK TABLE "${schemaOf(A)}"."backup_status" IN ACCESS EXCLUSIVE MODE`);
    const logs: string[] = [];
    const started = Date.now();
    try {
      const n = await markSchedulesBackedUp([{ scheduleId: A, at: t("2026-12-07T05:00:00Z") }, { scheduleId: B, at: t("2026-12-07T05:00:00Z") }], (m) => logs.push(m));
      expect(n).toBe(1); // B marked, A skipped
      expect(Date.now() - started).toBeLessThan(MARK_TIMEOUT_MS * 3);
      expect(logs.some((m) => m.includes(A))).toBe(true);
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
    expect((await last(B))?.toISOString()).toBe("2026-12-07T05:00:00.000Z");
  }, T);

  it("a directory read that fails is logged and marks nothing; it never throws", async () => {
    const { markSchedulesBackedUp } = await import("../backup/backup-marks");
    const holder = pg.newClient();
    await holder.connect();
    await holder.query(`BEGIN; LOCK TABLE yosched_dir."schedules" IN ACCESS EXCLUSIVE MODE`);
    const logs: string[] = [];
    try {
      expect(await markSchedulesBackedUp([{ scheduleId: B, at: t("2026-12-07T06:00:00Z") }], (m) => logs.push(m))).toBe(0);
      expect(logs.some((m) => m.includes("Backup due"))).toBe(true);
    } finally {
      await holder.query("ROLLBACK");
      await holder.end();
    }
    expect(await last(B)).toBeNull();
  }, T);
});

describe("the server's automatic backup marks every schedule its file holds", () => {
  const file = (createdAt: string) => ({
    kind: "server-backup", createdAt,
    companies: [{ schedules: [{ id: A, slug: "a", name: "A", backup: {} }, { id: B, slug: "b", name: "B", backup: {} }] }],
    notIncluded: [{ scheduleId: C, companyId: CO, slug: "c", name: "C", status: "provisioning" }],
  });
  const dueDeps = async (overrides: Record<string, unknown> = {}) => {
    const { serverJobDeps } = await import("../backup/server-auto");
    const real = serverJobDeps();
    const at = t("2026-12-08T02:00:00Z");
    return {
      ...real,
      now: () => at,
      exclusive: <X,>(fn: () => Promise<X>) => fn(),
      readState: async () => ({
        settings: { autoEnabled: true, autoTime: "01:00", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10, publicKey: "pk", keyId: "k", keyCreatedAt: at, verifiedAt: at },
        status: { lastAutoSuccessAt: null, lastAutoAttemptAt: null, lastAutoError: null }, zone: "UTC",
      }),
      encode: async () => Buffer.from("x"),
      write: async () => {},
      cleanPartials: async () => {},
      list: async () => [],
      remove: async () => {},
      log: () => {},
      ...overrides,
    };
  };

  it("a run marks the schedules in the file at the file's time, not the ones it lists as not included", async () => {
    const { runAutoBackup } = await import("../backup/auto-job");
    st.file = file("2026-12-08T01:59:00.000Z");
    // C is ready here, so only the file's mapping (notIncluded is never marked) keeps it unmarked (review #5277).
    await q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE id = $1`, [C]);
    try {
      expect(await runAutoBackup(await dueDeps() as never)).toBe("ok");
    } finally {
      await q(`UPDATE yosched_dir.schedules SET status = 'provisioning' WHERE id = $1`, [C]);
    }
    expect((await last(A))?.toISOString()).toBe("2026-12-08T01:59:00.000Z");
    expect((await last(B))?.toISOString()).toBe("2026-12-08T01:59:00.000Z");
    expect(await last(C)).toBeNull();
  }, T);

  it("a run whose file is not written marks nothing", async () => {
    const { runAutoBackup } = await import("../backup/auto-job");
    st.file = file("2026-12-08T01:59:00.000Z");
    expect(await runAutoBackup(await dueDeps({ write: async () => { throw Object.assign(new Error("disk"), { code: "ENOSPC" }); } }) as never)).toBe("failed");
    expect(await runAutoBackup(await dueDeps({ encode: async () => { throw new Error("too big"); } }) as never)).toBe("failed");
    expect(await last(A)).toBeNull();
    expect(await last(B)).toBeNull();
  }, T);

  it("a mark that fails never turns the run into a failure", async () => {
    const { runAutoBackup } = await import("../backup/auto-job");
    st.file = file("2026-12-08T01:59:00.000Z");
    await q(`ALTER TABLE "${schemaOf(A)}"."backup_status" RENAME TO "backup_status_gone"`);
    try {
      expect(await runAutoBackup(await dueDeps() as never)).toBe("ok");
    } finally {
      await q(`ALTER TABLE "${schemaOf(A)}"."backup_status_gone" RENAME TO "backup_status"`);
    }
    expect((await last(B))?.toISOString()).toBe("2026-12-08T01:59:00.000Z");
    const s = await q(`SELECT "lastAutoError" FROM yosched_dir.server_backup_status`);
    expect(s.rows[0]?.lastAutoError ?? null).toBeNull();
  }, T);

  it("after a server run, a schedule with no backup of its own is not due", async () => {
    const { runAutoBackup } = await import("../backup/auto-job");
    const { backupDue } = await import("../backup/reminder");
    st.file = file(new Date(Date.now() - 60_000).toISOString());
    expect(backupDue(await last(B), 7, new Date())).toBe(true);
    expect(await runAutoBackup(await dueDeps() as never)).toBe("ok");
    expect(backupDue(await last(B), 7, new Date())).toBe(false);
  }, T);
});
