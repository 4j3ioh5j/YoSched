import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import { SCHEDULE_MIGRATIONS } from "@/lib/directory/schedule-migrations.generated";
import { SERVER_SETTINGS_MIGRATION } from "@/lib/backup/server-settings-restore";

// Card #753 slice F (PLAN r2, approved #5202): restore rights per level. A Company Admin restores any one of their
// company's schedules and a Server Admin any schedule, from the schedule's file, the company file's section for it,
// or (Server Admin only) the server file; rights decided before the body and again inside the restore fence; a
// safety copy first. Only a Server Admin's restore changes the server's sign-in rules (every restoreBackup caller).
// On a REAL Postgres (a private embedded server; never the live one), the backups in a private folder.

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "cd".repeat(32);
  return { who: { loginId: "ladmin", isServerAdmin: true } as { loginId: string; isServerAdmin: boolean } };
});
vi.mock("next-auth/providers/credentials", () => ({ default: (c: unknown) => c }));
vi.mock("next-auth", () => ({ default: () => ({ handlers: {}, auth: async () => null, signIn: async () => {}, signOut: async () => {} }) }));
vi.mock("@/lib/device-trust", () => ({ isDeviceTrusted: async () => false }));
vi.mock("@/lib/login-log", () => ({ logLogin: async () => {} }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: () => ({ allowed: true }) }));
vi.mock("@/lib/auth-guard", () => ({
  getDirectorySession: async (opts: { serverAdmin?: boolean } = {}) => {
    const who = st.who;
    if (!who.loginId) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }), session: null };
    if (opts.serverAdmin && !who.isServerAdmin) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }), session: null };
    const { getDirEpoch } = await import("@/lib/directory/logins");
    const sv = (await pg.admin.query(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [who.loginId])).rows[0].sessionVersion as number;
    return { error: null, session: { user: { id: who.loginId } }, loginId: who.loginId, isServerAdmin: who.isServerAdmin,
      actor: { loginId: who.loginId, sv, ep: await getDirEpoch() } };
  },
}));

let pg: TestPg;
let MAIN: string;
const PASS = "a passphrase long enough";
const HASH = hashSync("pw-admin-1", 4);
const EXCLUDED = ["login_logs", "user_activity", "backup_status", "_prisma_migrations", "auth_state"];
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { st.who = { loginId, isServerAdmin }; };
type Ref = { id: string; schemaName: string };
const C = { id: "cf1", A: {} as Ref, B: {} as Ref };

beforeAll(async () => {
  process.env.YOSCHED_BACKUP_DIR = mkdtempSync(path.join(tmpdir(), "yosched-f-"));
  pg = await startTestPg(["public"]);
  MAIN = (await q(`SELECT "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].companyId;
  await q(`DELETE FROM public."_prisma_migrations"`);
  for (const mg of SCHEDULE_MIGRATIONS) await q(`INSERT INTO public."_prisma_migrations" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (gen_random_uuid()::text, $1, now(), $2, 1)`, [mg.checksum, mg.name]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, 4, $1, now()),
    ('lca', 'user-3@example.com', 'Company Admin', false, 0, $1, now()),
    ('lother', 'user-6@example.com', 'Other Admin', false, 0, $1, now()),
    ('lplain', 'user-7@example.com', 'Plain Person', false, 0, $1, now()),
    ('lsa', 'user-8@example.com', 'Schedule Admin', false, 0, $1, now())`, [HASH]);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lother')`, [MAIN]);
  await q(`SET session_replication_role = replica;
    INSERT INTO public.groups (id, name, permissions, level, "updatedAt") VALUES ('gadm', 'Admin', ARRAY['data:backup','users:view','users:edit'], 3, now());
    INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('uadm', 'Server Admin', 'gadm', 'ladmin', true, now());
    SET session_replication_role = origin;`);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ($1, 'co-f', 'Company F', 'active', now())`, [C.id]);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca')`, [C.id]);
  const { provisionSchedule } = await import("@/lib/directory/provision");
  const mk = (slug: string) => provisionSchedule({ companyId: C.id, name: slug.toUpperCase(), slug, creator: { loginId: "ladmin", name: "Server Admin" } });
  const A = await mk("a-sched"), B = await mk("b-sched");
  C.A = { id: A.id, schemaName: A.schemaName }; C.B = { id: B.id, schemaName: B.schemaName };
  for (const s of [C.A, C.B]) {
    await q(`INSERT INTO ${s.schemaName}.groups (id, name, permissions, level, "updatedAt") VALUES ('gsa', 'Schedule Admins', ARRAY['data:backup'], 3, now())`);
    await q(`INSERT INTO ${s.schemaName}.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('usa', 'Schedule Admin', 'gsa', 'lsa', true, now())`);
    await q(`INSERT INTO ${s.schemaName}.scheduling_preferences (id) VALUES ('default') ON CONFLICT (id) DO NOTHING`);
  }
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
}, 240_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

const T = 300_000;
const actor = async (loginId: string) => {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [loginId])).rows[0].sessionVersion as number;
  return { loginId, sv, ep: await getDirEpoch() };
};
const mod = () => import("@/lib/directory/schedule-restore");
const enc = async (p: unknown) => (await import("@/lib/backup/format")).encodeBackup(p, PASS, { N: 1024 });
async function hashSchema(schema: string): Promise<Record<string, string>> {
  const t = (await q(`SELECT table_name FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY 1`, [schema])).rows.map((r) => r.table_name as string).filter((n) => !EXCLUDED.includes(n));
  const out: Record<string, string> = {};
  for (const n of t) out[n] = (await q(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) h FROM "${schema}"."${n}" x`)).rows[0].h;
  return out;
}
const addGroup = (s: Ref, name: string) => q(`INSERT INTO ${s.schemaName}.groups (id, name, permissions, level, "updatedAt") VALUES (gen_random_uuid()::text, $1, ARRAY[]::text[], 0, now())`, [name]);
async function scheduleFile(s: Ref, edit?: (p: Record<string, unknown>) => void): Promise<Buffer> {
  const { runInSchedule } = await import("@/lib/schedule-context");
  const { snapshotPayload } = await import("@/lib/backup/service");
  const p = JSON.parse(JSON.stringify(await runInSchedule(s, () => snapshotPayload()))) as Record<string, unknown>;
  edit?.(p);
  return enc(p);
}
async function companyFile(edit?: (p: Record<string, unknown>) => void): Promise<Buffer> {
  const { buildCompanyPackage } = await import("@/lib/directory/company-package");
  const p = JSON.parse(JSON.stringify(await buildCompanyPackage({ companyId: C.id, actorLoginId: "ladmin" }))) as Record<string, unknown>;
  edit?.(p);
  return enc(p);
}
const safetyDir = async (s: Ref) => (await import("@/lib/backup/service")).scheduleBackupDir(s);
const safetyFiles = async (s: Ref) => { try { return readdirSync(await safetyDir(s)).filter((n) => n.startsWith("pre-restore-")).sort(); } catch { return []; } };
const restoreAs = async (by: string, o: { bytes?: Buffer; savedName?: string; scheduleId?: string }, hooks = {}) =>
  (await mod()).restoreScheduleAsAdmin({ scheduleId: o.scheduleId ?? C.A.id, actor: await actor(by), passphrase: PASS, bytes: o.bytes, savedName: o.savedName }, hooks);

describe("card #753 F: who may restore a schedule on the admin page", () => {
  it("authority: no right -> 403 (a plain person, another company's admin, a Schedule Admin of this schedule); this company's admin and a Server Admin pass; a stale session -> 401 (PLAN test 1)", async () => {
    const { scheduleRestoreAuthority, ScheduleRestoreError } = await mod();
    const { SessionEndedError } = await import("@/lib/directory/dir-write");
    for (const who of ["lplain", "lother", "lsa"]) {
      const e = await scheduleRestoreAuthority(await actor(who), C.A.id).catch((x) => x);
      expect(e).toBeInstanceOf(ScheduleRestoreError);
      expect(e.status).toBe(403);
    }
    expect((await scheduleRestoreAuthority(await actor("lca"), C.A.id)).level).toBe("company");
    expect((await scheduleRestoreAuthority(await actor("ladmin"), C.A.id)).level).toBe("server");
    const stale = { ...(await actor("lca")), sv: 99 };
    expect(await scheduleRestoreAuthority(stale, C.A.id).catch((x) => x)).toBeInstanceOf(SessionEndedError);
  }, T);

  it("the route decides before reading the body: signed out 401, no right 403; the body is never read (PLAN test 1)", async () => {
    const route = await import("@/app/api/dir/schedules/backup-restore/route");
    let read = false;
    const body = () => new ReadableStream({ pull() { read = true; throw new Error("the body was read"); } }, { highWaterMark: 0 });
    const post = () => route.POST(new Request(`http://localhost/api/dir/schedules/backup-restore?scheduleId=${C.A.id}`,
      { method: "POST", body: body(), headers: { "content-type": "multipart/form-data; boundary=x" }, duplex: "half" } as RequestInit));
    as("");
    expect((await post()).status).toBe(401);
    for (const who of ["lplain", "lother", "lsa"]) { as(who); expect((await post()).status).toBe(403); }
    expect(read).toBe(false);
    as("lca");
    expect((await route.GET(new Request(`http://localhost/api/dir/schedules/backup-restore?scheduleId=${C.A.id}`))).status).toBe(200);
    as("lplain");
    expect((await route.GET(new Request(`http://localhost/api/dir/schedules/backup-restore?scheduleId=${C.A.id}`))).status).toBe(403);
    as("ladmin", true);
  }, T);

  it("a deleted schedule: 410 for a Company Admin and a Server Admin, nothing written (PLAN test 1, r2)", async () => {
    const bytes = await scheduleFile(C.B);
    await addGroup(C.B, "after the file");
    const before = await hashSchema(C.B.schemaName);
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = now() WHERE id = $1`, [C.B.id]);
    const { ScheduleDeletedError } = await import("@/lib/directory/deleted-errors");
    try {
      for (const who of ["lca", "ladmin"]) {
        const e = await restoreAs(who, { bytes, scheduleId: C.B.id }).catch((x) => x);
        expect(e).toBeInstanceOf(ScheduleDeletedError);
        expect(e.message).toMatch(/in Deleted\. Bring it back first/);
      }
      expect(await hashSchema(C.B.schemaName)).toEqual(before);
    } finally {
      await q(`UPDATE yosched_dir.schedules SET "deletedAt" = NULL WHERE id = $1`, [C.B.id]);
    }
  }, T);

  it("a Company Admin who loses the company while the restore waits for the fence writes nothing (PLAN test 2)", async () => {
    const { withRestoreFence } = await import("@/lib/write-gate");
    const { ScheduleRestoreError } = await mod();
    const bytes = await scheduleFile(C.A);
    await addGroup(C.A, "made after the file");
    const before = await hashSchema(C.A.schemaName);
    const safety = await safetyFiles(C.A);
    let removed: Promise<unknown> | undefined;
    const e = await restoreAs("lca", { bytes }, { beforeFence: async () => {
      removed = withRestoreFence(() => q(`DELETE FROM yosched_dir.company_admins WHERE "companyId" = $1 AND "loginId" = 'lca'`, [C.id]));
    } }).catch((x) => x);
    await removed;
    await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca')`, [C.id]);
    expect(e).toBeInstanceOf(ScheduleRestoreError);
    expect(e.status).toBe(403);
    expect(await hashSchema(C.A.schemaName)).toEqual(before);
    expect(await safetyFiles(C.A)).toEqual(safety);
  }, T);
});

describe("card #753 F: restoring a schedule on the admin page", () => {
  it("a Company Admin from the schedule's file: back as in the file, a safety copy first; putting the safety copy back by name returns the state before (PLAN test 3)", async () => {
    const want = await hashSchema(C.A.schemaName);
    const bytes = await scheduleFile(C.A);
    await addGroup(C.A, "made after the file 2");
    const before = await hashSchema(C.A.schemaName);
    const r = await restoreAs("lca", { bytes });
    expect(r.from).toBe("schedule");
    expect(r.safetyFile).toMatch(/^pre-restore-.*\.yosched-backup$/);
    expect(await hashSchema(C.A.schemaName)).toEqual(want);
    const listed = (await mod()).listScheduleSafety(C.A);
    expect((await listed).map((x) => x.name)).toContain(r.safetyFile);
    const back = await restoreAs("lca", { savedName: r.safetyFile! });
    expect(back.safetyFile).not.toBe(r.safetyFile);
    expect(await hashSchema(C.A.schemaName)).toEqual(before);
    for (const bad of ["../x.yosched-backup", "pre-restore-x.txt", "pre-restore-missing.yosched-backup"]) {
      const e = await restoreAs("lca", { savedName: bad }).catch((x) => x);
      expect(e.status).toBe(400);
    }
  }, T);

  it("from the company file: this schedule's section; another company's, another server's, or a file without it is refused and nothing is written (PLAN test 4)", async () => {
    const want = await hashSchema(C.A.schemaName);
    const good = await companyFile();
    const other = await companyFile((p) => { (p.company as { id: string }).id = "cnope"; });
    const elsewhere = await companyFile((p) => { const sv = p.server as { id: string }; sv.id = sv.id.slice(0, -1) + (sv.id.endsWith("0") ? "1" : "0"); });
    const without = await companyFile((p) => { p.schedules = (p.schedules as { id: string }[]).filter((s) => s.id !== C.A.id); });
    await addGroup(C.A, "made after the company file");
    const before = await hashSchema(C.A.schemaName);
    for (const [bytes, status, text] of [[other, 409, /another company/], [elsewhere, 409, /another server/], [without, 404, /no data for this schedule/]] as const) {
      const e = await restoreAs("lca", { bytes }).catch((x) => x);
      expect(`${e.status} ${e.message}`).toMatch(new RegExp(`^${status} .*${text.source}`));
    }
    expect(await hashSchema(C.A.schemaName)).toEqual(before);
    const r = await restoreAs("lca", { bytes: good });
    expect(r.from).toBe("company");
    expect(await hashSchema(C.A.schemaName)).toEqual(want);
  }, T);

  it("from the server file: a Server Admin restores the schedule; a Company Admin is refused, nothing written (PLAN test 5)", async () => {
    const { buildServerBackup } = await import("@/lib/backup/server-backup");
    const want = await hashSchema(C.A.schemaName);
    const bytes = await enc(await buildServerBackup());
    await addGroup(C.A, "made after the server file");
    const before = await hashSchema(C.A.schemaName);
    const e = await restoreAs("lca", { bytes }).catch((x) => x);
    expect(e.status).toBe(403);
    expect(e.message).toMatch(/server backup: a Server Admin restores from it/);
    expect(await hashSchema(C.A.schemaName)).toEqual(before);
    const r = await restoreAs("ladmin", { bytes });
    expect(r.from).toBe("server");
    expect(await hashSchema(C.A.schemaName)).toEqual(want);
  }, T);
});

describe("card #753 F: only a Server Admin's restore changes the server's sign-in rules (PLAN test 6, every restoreBackup caller)", () => {
  const rules = async () => (await q(`SELECT "requireTotp", "deviceTrustDays" FROM yosched_dir.server_settings WHERE id = 'default'`)).rows[0] as { requireTotp: boolean; deviceTrustDays: number };
  const lax = () => q(`UPDATE yosched_dir.server_settings SET "requireTotp" = false, "deviceTrustDays" = 30 WHERE id = 'default'`);
  const old = (p: Record<string, unknown>) => {
    p.migrations = (p.migrations as string[]).filter((m) => m !== SERVER_SETTINGS_MIGRATION);
    const prefs = (p.tables as Record<string, Record<string, unknown>[]>).scheduling_preferences;
    prefs[0] = { ...prefs[0], requireTotp: true, deviceTrustDays: 3 };
  };
  const strict = { requireTotp: true, deviceTrustDays: 3 };
  const unchanged = { requireTotp: false, deviceTrustDays: 30 };

  it("the new admin-page restore: a Company Admin's leaves them (and says so); a Server Admin's makes them stricter", async () => {
    const bytes = await scheduleFile(C.A, (p) => { old(p); });
    await lax();
    const r = await restoreAs("lca", { bytes });
    expect(r.signInRulesSkipped).toBe(true);
    expect(await rules()).toEqual(unchanged);
    await restoreAs("ladmin", { bytes });
    expect(await rules()).toEqual(strict);
  }, T);

  it("the whole-company restore (D2): a Company Admin's leaves them; a Server Admin's makes them stricter", async () => {
    const bytes = await companyFile((p) => { for (const s of p.schedules as { backup: Record<string, unknown> }[]) old(s.backup); });
    const { restoreCompanyBackup } = await import("@/lib/directory/company-restore");
    await lax();
    await restoreCompanyBackup({ companyId: C.id, actor: await actor("lca"), passphrase: PASS, bytes });
    expect(await rules()).toEqual(unchanged);
    await restoreCompanyBackup({ companyId: C.id, actor: await actor("ladmin"), passphrase: PASS, bytes });
    expect(await rules()).toEqual(strict);
  }, T);

  it("Settings (a Schedule Admin, not a Server Admin): leaves them; a Server Admin with a role there: stricter", async () => {
    const { restoreBackup } = await import("@/lib/backup/service");
    const { runInSchedule } = await import("@/lib/schedule-context");
    const bytes = await scheduleFile(C.A, (p) => { old(p); });
    await lax();
    await runInSchedule(C.A, () => restoreBackup(bytes, PASS, "replace", null, undefined, { serverSettings: { loginId: "lsa" } }));
    expect(await rules()).toEqual(unchanged);
    await runInSchedule(C.A, () => restoreBackup(bytes, PASS, "replace", null, undefined, { serverSettings: { loginId: "ladmin" } }));
    expect(await rules()).toEqual(strict);
    // No option (a caller that forgot it): skipped, fail closed.
    await lax();
    const r = await runInSchedule(C.A, () => restoreBackup(bytes, PASS, "replace", null));
    expect(r.signInRulesSkipped).toBe(true);
    expect(await rules()).toEqual(unchanged);
  }, T);

  it("the server file's schedule part (a Server Admin): stricter", async () => {
    const { restoreServerPart } = await import("@/lib/backup/server-restore");
    const { buildServerBackup } = await import("@/lib/backup/server-backup");
    const file = JSON.parse(JSON.stringify(await buildServerBackup())) as { companies: { company: { id: string }; schedules: { id: string; backup: Record<string, unknown> }[] }[] };
    old(file.companies.find((c) => c.company.id === C.id)!.schedules.find((s) => s.id === C.A.id)!.backup);
    await lax();
    await restoreServerPart({ part: "schedule", scheduleId: C.A.id, bytes: await enc(file), passphrase: PASS, keyFile: null, actor: await actor("ladmin") });
    expect(await rules()).toEqual(strict);
    await lax();
  }, T);
});

describe("card #753 F: Settings rechecks its caller inside the fence (PLAN test 6b)", () => {
  it("the Schedule Admin's group loses data:backup while the restore waits: 403, nothing written, no safety copy", async () => {
    const { restoreBackup } = await import("@/lib/backup/service");
    const { runInSchedule } = await import("@/lib/schedule-context");
    const { withRestoreFence } = await import("@/lib/write-gate");
    const { settingsRecheck } = await import("@/lib/backup/restore-recheck");
    const bytes = await scheduleFile(C.A);
    await addGroup(C.A, "made after the file 3");
    const before = await hashSchema(C.A.schemaName);
    const safety = await safetyFiles(C.A);
    const a = await actor("lsa");
    const lost = withRestoreFence(() => q(`UPDATE ${C.A.schemaName}.groups SET permissions = ARRAY[]::text[] WHERE id = 'gsa'`));
    const e = await runInSchedule(C.A, () => restoreBackup(bytes, PASS, "replace", null, undefined, { serverSettings: { loginId: "lsa" }, recheck: settingsRecheck(a) })).catch((x) => x);
    await lost;
    await q(`UPDATE ${C.A.schemaName}.groups SET permissions = ARRAY['data:backup'] WHERE id = 'gsa'`);
    expect(e.status).toBe(403);
    expect(await hashSchema(C.A.schemaName)).toEqual(before);
    expect(await safetyFiles(C.A)).toEqual(safety);
  }, T);
});

describe("card #753 F: the safety copy comes first, and the rights read in the fence decide (PLAN tests 3, 6, 9)", () => {
  it("a write that fails after the safety copy: the schedule is unchanged and the copy is on disk; it puts back the same state (PLAN test 3)", async () => {
    // The file passes every check; the database refuses one of its rows (a rule added for this test only), so the
    // failure lands after the safety copy is written.
    const bytes = await scheduleFile(C.A, (p) => {
      const groups = (p.tables as Record<string, Record<string, unknown>[]>).groups;
      groups[0] = { ...groups[0], name: "refused by the test rule" };
    });
    await addGroup(C.A, "made after the bad file");
    const before = await hashSchema(C.A.schemaName);
    const safety = await safetyFiles(C.A);
    await q(`ALTER TABLE ${C.A.schemaName}.groups ADD CONSTRAINT test_refuse CHECK (name <> 'refused by the test rule')`);
    let e: unknown;
    try { e = await restoreAs("lca", { bytes }).catch((x) => x); }
    finally { await q(`ALTER TABLE ${C.A.schemaName}.groups DROP CONSTRAINT test_refuse`); }
    expect(String((e as Error)?.message)).toMatch(/test_refuse/);
    expect(await hashSchema(C.A.schemaName)).toEqual(before);
    const made = (await safetyFiles(C.A)).filter((n) => !safety.includes(n));
    expect(made).toHaveLength(1);
    await restoreAs("lca", { savedName: made[0] });
    expect(await hashSchema(C.A.schemaName)).toEqual(before);
  }, T);

  it("a Server Admin demoted while the restore waits for the fence: the old file's sign-in rules are skipped (admin page and Settings) (PLAN test 6)", async () => {
    const { withRestoreFence } = await import("@/lib/write-gate");
    const { restoreBackup } = await import("@/lib/backup/service");
    const { runInSchedule } = await import("@/lib/schedule-context");
    const rules = async () => (await q(`SELECT "requireTotp", "deviceTrustDays" FROM yosched_dir.server_settings WHERE id = 'default'`)).rows[0];
    const lax = () => q(`UPDATE yosched_dir.server_settings SET "requireTotp" = false, "deviceTrustDays" = 30 WHERE id = 'default'`);
    const bytes = await scheduleFile(C.A, (p) => {
      p.migrations = (p.migrations as string[]).filter((m) => m !== SERVER_SETTINGS_MIGRATION);
      const prefs = (p.tables as Record<string, Record<string, unknown>[]>).scheduling_preferences;
      prefs[0] = { ...prefs[0], requireTotp: true, deviceTrustDays: 3 };
    });
    // A second Server Admin who is also this company's admin: demoted, they still restore at the company level.
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "updatedAt") VALUES ('lsa2', 'user-9@example.com', 'Second Admin', true, 0, $1, now())`, [HASH]);
    await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lsa2')`, [C.id]);
    const demote = () => withRestoreFence(() => q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'lsa2'`));
    const promote = () => q(`UPDATE yosched_dir.logins SET "isServerAdmin" = true WHERE id = 'lsa2'`);
    try {
      await lax();
      let d: Promise<unknown> | undefined;
      const r = await restoreAs("lsa2", { bytes }, { beforeFence: async () => { d = demote(); } });
      await d;
      expect(r.signInRulesSkipped).toBe(true);
      expect(await rules()).toEqual({ requireTotp: false, deviceTrustDays: 30 });
      await promote();
      const d2 = demote();
      const r2 = await runInSchedule(C.A, () => restoreBackup(bytes, PASS, "replace", null, undefined, { serverSettings: { loginId: "lsa2" } }));
      await d2;
      expect(r2.signInRulesSkipped).toBe(true);
      expect(await rules()).toEqual({ requireTotp: false, deviceTrustDays: 30 });
    } finally {
      await q(`DELETE FROM yosched_dir.company_admins WHERE "loginId" = 'lsa2'`);
      await q(`DELETE FROM yosched_dir.logins WHERE id = 'lsa2'`);
      await lax();
    }
  }, T);

  it("every restoreBackup caller is in the decision-4 table: its sign-in rules option, and the safety copy skipped only in the whole-server run (PLAN test 9)", async () => {
    const { execFileSync } = await import("node:child_process");
    const root = path.resolve(__dirname, "../../..");
    const hits = execFileSync("git", ["grep", "-n", "restoreBackup(", "--", "src", ":!*.test.ts", ":!*__tests__*"], { cwd: root, encoding: "utf8" })
      .trim().split("\n").filter((l) => !/export async function restoreBackup\(/.test(l));
    // file -> what its call passes. A new caller fails here until it is added (and its option decided).
    const table: Record<string, RegExp> = {
      "src/app/api/backup/restore/route.ts": /restoreBackup\(up\.bytes/, // Settings: { serverSettings: { loginId }, recheck } on the next line
      "src/lib/backup/server-restore.ts": /serverSettings: true/,
      "src/lib/backup/service.ts": /"initial".*serverSettings: true/,
      "src/lib/directory/company-restore.ts": /may\?\.isServerAdmin \? \{ serverSettings: true \} : \{\}/,
      "src/lib/directory/schedule-restore.ts": /a\.level === "server" \? \{ serverSettings: true \} : \{\}/,
    };
    expect(hits.length).toBe(6);
    for (const h of hits) {
      const file = h.split(":")[0];
      expect(Object.keys(table)).toContain(file);
      expect(h).toMatch(table[file]);
    }
    const settings = (await import("node:fs")).readFileSync(path.join(root, "src/app/api/backup/restore/route.ts"), "utf8");
    expect(settings).toMatch(/serverSettings: \{ loginId \}, recheck: settingsRecheck\(actor\)/);
    // The safety copy is skipped only where a whole-server run's own server safety copy holds the data.
    const all = execFileSync("git", ["grep", "-n", "safety: false\\|, safety, \\|safety: safety", "--", "src", ":!*.test.ts", ":!*__tests__*"], { cwd: root, encoding: "utf8" }).trim().split("\n");
    expect(all.every((l) => l.startsWith("src/lib/backup/server-restore.ts:") || /^src\/lib\/backup\/service\.ts:\d+:\s*\/\//.test(l))).toBe(true);
  });
});

// Card #790 (slice F follow-ups): one schedule restores from an OLDER company file (any file this build can read,
// as the whole-company restore takes it), and the whole-company restore says when an old file's sign-in rules were
// left alone, as the schedule restore does. (A schedule made again from the file needs this build's exact
// migrations, so an old file's rules never reach that path.)
describe("card #790: schedule restore follow-ups", () => {
  const rules = async () => (await q(`SELECT "requireTotp", "deviceTrustDays" FROM yosched_dir.server_settings WHERE id = 'default'`)).rows[0] as { requireTotp: boolean; deviceTrustDays: number };
  const lax = () => q(`UPDATE yosched_dir.server_settings SET "requireTotp" = false, "deviceTrustDays" = 30 WHERE id = 'default'`);
  const oldRules = (p: Record<string, unknown>) => {
    p.migrations = (p.migrations as string[]).filter((m) => m !== SERVER_SETTINGS_MIGRATION);
    const prefs = (p.tables as Record<string, Record<string, unknown>[]>).scheduling_preferences;
    prefs[0] = { ...prefs[0], requireTotp: true, deviceTrustDays: 3 };
  };

  it("a company file made by an older build (one schedule migration behind): a Company Admin restores one schedule from it; a newer one is still refused", async () => {
    const newest = SCHEDULE_MIGRATIONS[SCHEDULE_MIGRATIONS.length - 1].name;
    const want = await hashSchema(C.A.schemaName);
    const older = await companyFile((p) => { for (const s of p.schedules as { backup: { migrations: string[] } }[]) s.backup.migrations = s.backup.migrations.filter((m) => m !== newest); });
    const newer = await companyFile((p) => { for (const s of p.schedules as { backup: { migrations: string[] } }[]) s.backup.migrations.push("29991231000000_not_in_this_build"); });
    await addGroup(C.A, "made after the older company file");
    const before = await hashSchema(C.A.schemaName);
    const e = await restoreAs("lca", { bytes: newer }).catch((x) => x);
    expect(e.name).toBe("BackupConflictError");
    expect(await hashSchema(C.A.schemaName)).toEqual(before);
    const r = await restoreAs("lca", { bytes: older });
    expect(r.from).toBe("company");
    expect(r.safetyFile).toMatch(/^pre-restore-/);
    expect(await hashSchema(C.A.schemaName)).toEqual(want);
  }, T);

  it("the whole-company restore says when an old file's sign-in rules were left alone: a Company Admin's yes, a Server Admin's no (they apply)", async () => {
    const { restoreCompanyBackup } = await import("@/lib/directory/company-restore");
    const bytes = await companyFile((p) => { for (const s of p.schedules as { backup: Record<string, unknown> }[]) oldRules(s.backup); });
    const current = await companyFile();
    await lax();
    const byCa = await restoreCompanyBackup({ companyId: C.id, actor: await actor("lca"), passphrase: PASS, bytes });
    expect(byCa.signInRulesSkipped).toBe(true);
    expect(await rules()).toEqual({ requireTotp: false, deviceTrustDays: 30 });
    const bySa = await restoreCompanyBackup({ companyId: C.id, actor: await actor("ladmin"), passphrase: PASS, bytes });
    expect(bySa.signInRulesSkipped).toBe(false);
    expect(await rules()).toEqual({ requireTotp: true, deviceTrustDays: 3 });
    await lax();
    const plain = await restoreCompanyBackup({ companyId: C.id, actor: await actor("lca"), passphrase: PASS, bytes: current });
    expect(plain.signInRulesSkipped).toBe(false);
  }, T);
});
