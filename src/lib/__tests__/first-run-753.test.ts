import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Client } from "pg";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #753 slice C (C1.2, C1.3 = card #760): first-run setup is keyed on what the server holds, not on
// schema public. Step 1 (the logins backup) is open while the directory has no login, even with no
// schedule at all; step 2 (a schedule backup) while exactly one schedule is ready and it is empty,
// wherever its data lives. The ready flip and the first-run restore serialize on one advisory lock taken
// first. The first schedule here lives in s_<id> (the layout after the move). Real Postgres; never live.

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const MAIN = "smain0000000000000000000";
const MAIN_S = `s_${MAIN}`;
const CO = "cmain0000000000000000000";
const PASS = "a long enough passphrase";
const ROOT = path.resolve(__dirname, "../../..");
let schedulePayload: unknown;
let loginsPayload: unknown;
const savedDir = process.env.YOSCHED_BACKUP_DIR;

async function wipe() {
  const { forgetScheduleList } = await import("@/lib/directory/schedules");
  await q("BEGIN");
  await q("SET LOCAL session_replication_role = replica");
  for (const t of ["assignments", "staff", "employment_types", "users", "groups"]) await q(`DELETE FROM ${MAIN_S}."${t}"`);
  await q(`DELETE FROM yosched_dir.logins`);
  await q("COMMIT");
  forgetScheduleList();
}
const counts = async (schema: string) => (await q(`SELECT (SELECT count(*) FROM "${schema}".users)::int AS u, (SELECT count(*) FROM "${schema}".staff)::int AS s`)).rows[0];

beforeAll(async () => {
  process.env.YOSCHED_BACKUP_DIR = mkdtempSync(path.join(tmpdir(), "yosched-fr753-"));
  pg = await startTestPg(["public", MAIN_S], ["public", MAIN_S], async (admin, schema) => {
    if (schema !== MAIN_S) return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Admin', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now())`);
    await admin.query(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et1', 'Full time', now())`);
    await admin.query(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('st1', 'Pat', 'PT', 'et1', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now())`);
  await q(`UPDATE yosched_dir.schedules SET "schemaName" = $2 WHERE id = $1`, [MAIN, MAIN_S]);
  const { setScheduleLoaderForTests, forgetScheduleList } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
  forgetScheduleList();
  const svc = await import("@/lib/backup/service");
  const { runInSchedule } = await import("@/lib/schedule-context");
  schedulePayload = await runInSchedule({ id: MAIN, schemaName: MAIN_S }, () => svc.snapshotPayload());
  loginsPayload = structuredClone(await svc.directoryPayload());
}, 180_000);
afterAll(async () => {
  if (savedDir === undefined) delete process.env.YOSCHED_BACKUP_DIR; else process.env.YOSCHED_BACKUP_DIR = savedDir;
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

describe("card #753 C1.2: first-run setup after the first schedule left public", () => {
  it("a fresh install whose one empty schedule is in s_<id>: both steps run, the data lands there, then setup closes", async () => {
    await wipe();
    const svc = await import("@/lib/backup/service");
    const { encodeBackup } = await import("@/lib/backup/format");
    expect(await svc.inFirstRun(async (t) => t?.id ?? "no schedule")).toBe(MAIN);
    const r1 = await svc.inFirstRun((t) => svc.restoreFirstRun(Buffer.from(""), "", null, t, loginsPayload));
    expect(r1?.kind).toBe("directory");
    expect(await svc.inFirstRun(async (t) => t?.id ?? "no schedule")).toBe(MAIN); // step 2 still open
    const r2 = await svc.inFirstRun(async (t) => svc.restoreFirstRun(await encodeBackup(schedulePayload, PASS), PASS, null, t));
    expect(r2?.kind).toBe("schedule");
    expect(await counts(MAIN_S)).toEqual({ u: 1, s: 1 });
    expect(await counts("public")).toEqual({ u: 0, s: 0 });
    expect(await svc.inFirstRun(async () => "open")).toBeNull();
  }, 120_000);

  it("no login and no schedule at all: step 1 is open, a schedule backup is refused, the logins backup closes it", async () => {
    await wipe();
    const svc = await import("@/lib/backup/service");
    const { encodeBackup } = await import("@/lib/backup/format");
    const { forgetScheduleList } = await import("@/lib/directory/schedules");
    await q(`UPDATE yosched_dir.schedules SET status = 'archived' WHERE id = $1`, [MAIN]);
    forgetScheduleList();
    try {
      expect(await svc.inFirstRun(async (t) => t?.id ?? "no schedule")).toBe("no schedule");
      await expect(svc.inFirstRun(async (t) => svc.restoreFirstRun(await encodeBackup(schedulePayload, PASS), PASS, null, t)))
        .rejects.toThrow(/no empty schedule/);
      const r = await svc.inFirstRun((t) => svc.restoreFirstRun(Buffer.from(""), "", null, t, loginsPayload));
      expect(r?.kind).toBe("directory");
      expect(await svc.inFirstRun(async () => "open")).toBeNull();
    } finally {
      await q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE id = $1`, [MAIN]);
      forgetScheduleList();
    }
  }, 120_000);

  it("with logins present, a second ready schedule closes step 2; with no login, step 1 stays open", async () => {
    await wipe();
    const svc = await import("@/lib/backup/service");
    const { forgetScheduleList } = await import("@/lib/directory/schedules");
    const SB = "sb7530000000000000000000";
    await q(`CREATE SCHEMA IF NOT EXISTS s_${SB}`);
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, $2, 'b753', 'B', $3, 'ready', now())`, [SB, CO, `s_${SB}`]);
    forgetScheduleList();
    try {
      expect(await svc.inFirstRun(async (t) => t?.id ?? "no schedule")).toBe("no schedule"); // no login: step 1
      await svc.inFirstRun((t) => svc.restoreFirstRun(Buffer.from(""), "", null, t, loginsPayload));
      expect(await svc.inFirstRun(async () => "open")).toBeNull();
    } finally {
      await q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [SB]);
      await q(`DROP SCHEMA s_${SB}`);
      forgetScheduleList();
    }
  }, 120_000);

  it("the setup code lives at the server level (the backup root), not in a schedule's folder", async () => {
    await wipe();
    const src = readFileSync(path.join(ROOT, "src/app/api/backup/initial/route.ts"), "utf8");
    expect(src).not.toMatch(/backupDir\(/);
    expect(src).toMatch(/backupRoot\(\)/);
    const { ensureSetupCode } = await import("@/lib/backup/setup-code");
    const { backupRoot } = await import("@/lib/backup/service");
    await ensureSetupCode(backupRoot());
    expect(existsSync(path.join(process.env.YOSCHED_BACKUP_DIR!, "schedules", MAIN))).toBe(false);
  }, 60_000);
});

describe("card #753 C1.3 (card #760): one first-run lock, taken first", () => {
  async function newSchedule(id: string, slug: string) {
    const { makeScheduleSchema, provisioningClient } = await import("@/lib/directory/provision");
    const c = await provisioningClient();
    await makeScheduleSchema(c, { id, companyId: CO, slug, name: slug });
    return c;
  }
  const flipOpts = { companyId: CO, creator: { loginId: "ladmin", name: "Server Admin" }, defaultGroups: true };

  it("a ready flip is refused while the one ready schedule (in s_<id>) is empty, and allowed once it has a user", async () => {
    await wipe();
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now())`);
    const { readyFlip, FirstRunOpenError } = await import("@/lib/directory/provision");
    const id = "sflip75300000000000000aa";
    const c = await newSchedule(id, "flip753");
    try {
      await expect(readyFlip(c, id, `s_${id}`, flipOpts)).rejects.toBeInstanceOf(FirstRunOpenError);
      await q(`INSERT INTO ${MAIN_S}.groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Admin', ARRAY['users:edit'], 3, now())`);
      await q(`INSERT INTO ${MAIN_S}.users (id, name, "groupId", "isActive", "updatedAt") VALUES ('u1', 'One', 'gadmin', true, now())`);
      await readyFlip(c, id, `s_${id}`, flipOpts);
      expect((await q(`SELECT status FROM yosched_dir.schedules WHERE id = $1`, [id])).rows[0].status).toBe("ready");
    } finally {
      await c.end().catch(() => {});
      await q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [id]);
      await q(`DROP SCHEMA IF EXISTS s_${id} CASCADE`);
    }
  }, 120_000);

  it("a flip waits on the first-run lock a first-run restore holds, then sees the restored schedule (no 40P01, no early read)", async () => {
    await wipe();
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now())`);
    const { readyFlip, FIRST_RUN_LOCK_SQL } = await import("@/lib/directory/provision");
    const id = "sflip75300000000000000bb";
    const c = await newSchedule(id, "flip753b");
    const restore: Client = pg.newClient();
    await restore.connect();
    try {
      // The "initial" restore's order: the first-run lock, then the schedule's tables, then it fills them.
      await restore.query("BEGIN");
      await restore.query(FIRST_RUN_LOCK_SQL);
      await restore.query(`LOCK TABLE ${MAIN_S}."users" IN ACCESS EXCLUSIVE MODE`);
      const flip = readyFlip(c, id, `s_${id}`, flipOpts);
      let waiting = false;
      for (let t = 0; t < 200 && !waiting; t++) {
        const r = await q(`SELECT count(*)::int n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`);
        waiting = r.rows[0].n > 0;
        if (!waiting) await new Promise((res) => setTimeout(res, 10));
      }
      expect(waiting).toBe(true);
      await restore.query(`INSERT INTO ${MAIN_S}.groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Admin', ARRAY['users:edit'], 3, now())`);
      await restore.query(`INSERT INTO ${MAIN_S}.users (id, name, "groupId", "isActive", "updatedAt") VALUES ('u1', 'One', 'gadmin', true, now())`);
      await restore.query("COMMIT");
      await flip;
      expect((await q(`SELECT status FROM yosched_dir.schedules WHERE id = $1`, [id])).rows[0].status).toBe("ready");
    } finally {
      await restore.end().catch(() => {});
      await c.end().catch(() => {});
      await q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [id]);
      await q(`DROP SCHEMA IF EXISTS s_${id} CASCADE`);
    }
  }, 120_000);

  it("the flip, rebuild Tx1 and the company import's final transaction take the first-run lock first and no table pre-locks", () => {
    for (const f of ["src/lib/directory/provision.ts", "src/lib/directory/rebuild.ts", "src/lib/directory/company-package.ts"]) {
      const src = readFileSync(path.join(ROOT, f), "utf8");
      expect(src, f).not.toMatch(/FIRST_SCHEDULE_LOCK_SQL|firstScheduleEmpty/);
    }
    const svc = readFileSync(path.join(ROOT, "src/lib/backup/service.ts"), "utf8");
    expect(svc).toMatch(/FIRST_RUN_LOCK_SQL/);
  });
});
