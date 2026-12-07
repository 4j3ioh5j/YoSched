import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import { SCHEDULE_MIGRATIONS } from "@/lib/directory/schedule-migrations.generated";

// Card #612 S3b: Copy schedule, on a REAL Postgres (a private embedded server; never the live database).
// Authority: a server administrator who can back up the source. The copy never carries the source's
// backup key, signs nobody out, and with "without access" leaves only the creator able to sign in.

let pg: TestPg;
let company: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const SOURCE = { id: "", schemaName: "public" };

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  company = (await q(`SELECT "companyId", id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].companyId;
  SOURCE.id = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  // The first schedule at exactly this build's migrations (the harness builds its tables from schema.prisma).
  await q(`DELETE FROM public."_prisma_migrations"`);
  for (const m of SCHEDULE_MIGRATIONS) await q(`INSERT INTO public."_prisma_migrations" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (gen_random_uuid()::text, $1, now(), $2, 1)`, [m.checksum, m.name]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, 4, now()),
    ('lstaff', 'user-2@example.com', 'Staff', false, 2, now()),
    ('lplain', 'user-3@example.com', 'Plain Admin', true, 0, now())`);
  await q(`SET session_replication_role = replica;
    INSERT INTO public.groups (id, name, permissions, level, "updatedAt") VALUES
      ('gadm', 'Admin', ARRAY['data:backup','users:view','users:edit'], 3, now()), ('gstf', 'Staff', ARRAY['schedule:view'], 0, now());
    INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES
      ('uadm', 'Server Admin', 'gadm', 'ladmin', true, now()), ('ustf', 'Staff', 'gstf', 'lstaff', true, now()), ('uplain', 'Plain', 'gstf', 'lplain', true, now());
    INSERT INTO public.backup_settings (id, "autoEnabled", "autoChosenAt", "publicKey", "keyId", "updatedAt") VALUES ('default', true, now(), 'PUBKEY', 'KEYID', now());
    SET session_replication_role = origin;`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

const versions = async () => (await q(`SELECT id, "sessionVersion" FROM yosched_dir.logins ORDER BY id`)).rows;

describe("card #612 S3b: Copy schedule", () => {
  it("with access: the same people reach the copy; no key, automatic backup on and nobody's choice yet; nobody signed out", async () => {
    const { copySchedule } = await import("@/lib/directory/copy-schedule");
    const before = await versions();
    const made = await copySchedule({ sourceScheduleId: SOURCE.id, companyId: company, name: "Copy", slug: "copy", withAccess: true, creator: { loginId: "ladmin", name: "Server Admin" } });
    const s = made.schemaName;
    expect((await q(`SELECT status FROM yosched_dir.schedules WHERE id = $1`, [made.id])).rows[0].status).toBe("ready");
    expect((await q(`SELECT id, "loginId", "isActive" FROM ${s}.users ORDER BY id`)).rows).toEqual([
      { id: "uadm", loginId: "ladmin", isActive: true }, { id: "uplain", loginId: "lplain", isActive: true }, { id: "ustf", loginId: "lstaff", isActive: true }]);
    expect((await q(`SELECT "autoEnabled", "autoChosenAt", "publicKey", "keyId" FROM ${s}.backup_settings`)).rows).toEqual([{ autoEnabled: true, autoChosenAt: null, publicKey: null, keyId: null }]); // card #796 S5: on, nobody's choice
    expect((await q(`SELECT permissions FROM ${s}.groups WHERE id = 'gadm'`)).rows[0].permissions).toEqual(["data:backup", "users:view", "users:edit"]); // the source's own groups
    expect(await versions()).toEqual(before);
  });

  it("without access: only the creator can sign in to the copy; history rows stay", async () => {
    const { copySchedule } = await import("@/lib/directory/copy-schedule");
    const made = await copySchedule({ sourceScheduleId: SOURCE.id, companyId: company, name: "Bare", slug: "bare", withAccess: false, creator: { loginId: "ladmin", name: "Server Admin" } });
    const rows = (await q(`SELECT id, "loginId", "isActive" FROM ${made.schemaName}.users ORDER BY id`)).rows;
    expect(rows).toEqual([
      { id: "uadm", loginId: "ladmin", isActive: true }, { id: "uplain", loginId: null, isActive: false }, { id: "ustf", loginId: null, isActive: false }]);
  });

  it("refuses a server administrator who can't back up the source, and leaves nothing behind", async () => {
    const { copySchedule, CopyNotAllowedError } = await import("@/lib/directory/copy-schedule");
    const n = async () => (await q(`SELECT count(*)::int n FROM yosched_dir.schedules`)).rows[0].n;
    const before = await n();
    await expect(copySchedule({ sourceScheduleId: SOURCE.id, companyId: company, name: "No", slug: "no", withAccess: false, creator: { loginId: "lplain", name: "Plain" } }))
      .rejects.toBeInstanceOf(CopyNotAllowedError);
    expect(await n()).toBe(before);
  });

  it("refuses a source that isn't at this build's migrations", async () => {
    const { copySchedule, CopySourceVersionError } = await import("@/lib/directory/copy-schedule");
    await q(`DELETE FROM public."_prisma_migrations" WHERE migration_name = $1`, [SCHEDULE_MIGRATIONS[SCHEDULE_MIGRATIONS.length - 1].name]);
    try {
      await expect(copySchedule({ sourceScheduleId: SOURCE.id, companyId: company, name: "Old", slug: "old", withAccess: false, creator: { loginId: "ladmin", name: "A" } }))
        .rejects.toBeInstanceOf(CopySourceVersionError);
    } finally {
      const last = SCHEDULE_MIGRATIONS[SCHEDULE_MIGRATIONS.length - 1];
      await q(`INSERT INTO public."_prisma_migrations" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (gen_random_uuid()::text, $1, now(), $2, 1)`, [last.checksum, last.name]);
    }
  });
});
