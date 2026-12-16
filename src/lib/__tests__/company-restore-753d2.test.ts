import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { withFrozenClock } from "./fixtures/frozen-clock";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import { SCHEDULE_MIGRATIONS } from "@/lib/directory/schedule-migrations.generated";

// Card #753 slice D2 (PLAN rounds 1-3, approved #5093): restore a company IN PLACE from its own company
// package, with a COMPLETE safety copy first ("company-safety"); replaying that safety copy is the same
// restore from another source, and takes its own safety copy first. On a REAL Postgres (a private embedded
// server; never the live one), the backups in a private folder.

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "cd".repeat(32);
  return { who: { loginId: "ladmin", isServerAdmin: true } as { loginId: string; isServerAdmin: boolean }, captured: null as null | { providers: { authorize: (c: unknown) => Promise<unknown> }[] } };
});
vi.mock("next-auth/providers/credentials", () => ({ default: (c: unknown) => c }));
vi.mock("next-auth", () => ({ default: (cfg: typeof st.captured) => { st.captured = cfg; return { handlers: {}, auth: async () => null, signIn: async () => {}, signOut: async () => {} }; } }));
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
const STAFF_TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const PW = { staff: "pw-staff-2", other: "pw-other-9" };
const HASH = { admin: hashSync("pw-admin-1", 4), staff: hashSync(PW.staff, 4), other: hashSync(PW.other, 4) };
const EXCLUDED = ["login_logs", "user_activity", "backup_status", "_prisma_migrations", "auth_state"];
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { st.who = { loginId, isServerAdmin }; };
let mailN = 100;

beforeAll(async () => {
  process.env.YOSCHED_BACKUP_DIR = mkdtempSync(path.join(tmpdir(), "yosched-d2-"));
  pg = await startTestPg(["public"]);
  MAIN = (await q(`SELECT "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].companyId;
  await q(`DELETE FROM public."_prisma_migrations"`);
  for (const mg of SCHEDULE_MIGRATIONS) await q(`INSERT INTO public."_prisma_migrations" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (gen_random_uuid()::text, $1, now(), $2, 1)`, [mg.checksum, mg.name]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, 4, $1, now()),
    ('lca', 'user-3@example.com', 'Company Admin', false, 0, $1, now()),
    ('lshared', 'user-5@example.com', 'Shared Person', false, 2, $1, now()),
    ('lother', 'user-6@example.com', 'Other Admin', false, 0, $1, now()),
    ('lplain', 'user-7@example.com', 'Plain Person', false, 0, $1, now()),
    ('lsa2', 'user-8@example.com', 'Second Admin', true, 0, $1, now())`, [HASH.admin]);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lother')`, [MAIN]);
  await q(`SET session_replication_role = replica;
    INSERT INTO public.groups (id, name, permissions, level, "updatedAt") VALUES
      ('gadm', 'Admin', ARRAY['data:backup','users:view','users:edit'], 3, now()), ('gstf', 'Staff', ARRAY['schedule:view'], 0, now());
    INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES
      ('uadm', 'Server Admin', 'gadm', 'ladmin', true, now()), ('ush', 'Shared Person', 'gstf', 'lshared', true, now());
    SET session_replication_role = origin;`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
}, 240_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

type Co = { id: string; A: { id: string; schemaName: string }; B: { id: string; schemaName: string }; staff: string; staffEmail: string; gone: string; goneEmail: string };

/** A company of its own per test: schedules A and B; a company-only person (2FA on), a person who will be
 *  gone, lca its administrator, lshared (also in the first schedule) in both schedules. */
async function setupCompany(tag: string, extra: string[] = []): Promise<Co> {
  const { encrypt } = await import("@/lib/crypto");
  const id = `c${tag}`;
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ($1, $2, $3, 'active', now())`, [id, `co-${tag}`, `Company ${tag}`]);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca')`, [id]);
  const staff = `ls${tag}`, gone = `lg${tag}`, staffEmail = `user-${mailN++}@example.com`, goneEmail = `user-${mailN++}@example.com`;
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "totpSecret", "totpEnabled", "mustChangePassword", "updatedAt") VALUES
    ($1, $2, 'Staff ' || $5, false, 3, $3, $4, true, false, now()), ($6, $7, 'Gone ' || $5, false, 0, $3, NULL, false, true, now())`,
  [staff, staffEmail, HASH.staff, encrypt(STAFF_TOTP), tag, gone, goneEmail]);
  const { provisionSchedule } = await import("@/lib/directory/provision");
  const mk = (slug: string) => provisionSchedule({ companyId: id, name: slug.toUpperCase(), slug, creator: { loginId: "ladmin", name: "Server Admin" } });
  const A = await mk("a-sched"), B = await mk("b-sched");
  for (const s of [A, B]) {
    for (const [uid, login, group] of [[`u${staff}`, staff, "Staff"], ["uca", "lca", "Admin"], [`u${gone}`, gone, "Staff"], ["ush", "lshared", "Staff"]]) {
      await q(`INSERT INTO ${s.schemaName}.users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT $1, $2, id, $2, true, now() FROM ${s.schemaName}.groups WHERE name = $3`, [uid, login, group]);
    }
  }
  await q(`INSERT INTO ${A.schemaName}.email_settings (id, enabled, host, password, "updatedAt") VALUES ('default', true, 'smtp.example.com', $1, now())
    ON CONFLICT (id) DO UPDATE SET enabled = true, host = EXCLUDED.host, password = EXCLUDED.password`, [encrypt("smtp-secret")]);
  for (const slug of extra) await mk(slug);
  return { id, A: { id: A.id, schemaName: A.schemaName }, B: { id: B.id, schemaName: B.schemaName }, staff, staffEmail, gone, goneEmail };
}

const actor = async (loginId: string) => {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [loginId])).rows[0].sessionVersion as number;
  return { loginId, sv, ep: await getDirEpoch() };
};
const mod = () => import("@/lib/directory/company-restore");
async function exportOf(co: Co, by = "ladmin", edit?: (p: Record<string, unknown>) => void): Promise<Buffer> {
  const { buildCompanyPackage } = await import("@/lib/directory/company-package");
  const p = JSON.parse(JSON.stringify(await buildCompanyPackage({ companyId: co.id, actorLoginId: by }))) as Record<string, unknown>;
  edit?.(p);
  return (await import("@/lib/backup/format")).encodeBackup(p, PASS, { N: 1024 });
}
async function restore(co: Co, bytes: Buffer, by = "ladmin", o: { choices?: Record<string, unknown>; keepName?: string } = {}, hooks: Record<string, unknown> = {}) {
  const { restoreCompanyBackup } = await mod();
  return restoreCompanyBackup({ companyId: co.id, actor: await actor(by), passphrase: PASS, bytes, choices: o.choices as never, keepName: o.keepName }, hooks as never);
}
async function check(co: Co, bytes: Buffer, by = "ladmin", choices?: Record<string, unknown>) {
  const { checkCompanyRestore } = await mod();
  return checkCompanyRestore({ companyId: co.id, actor: await actor(by), passphrase: PASS, bytes, choices: choices as never });
}
const safetyDir = (co: Co) => path.join(process.env.YOSCHED_BACKUP_DIR!, "companies", co.id);
const safetyFiles = (co: Co) => { try { return readdirSync(safetyDir(co)).filter((n) => n.endsWith(".yosched-backup")).sort(); } catch { return []; } };
const readSafety = async (co: Co, name: string) => (await import("node:fs/promises")).readFile(path.join(safetyDir(co), name));

/** Every table of a schedule (but the ones no backup holds), each as one hash of its full rows. */
async function hashSchema(schema: string): Promise<Record<string, string>> {
  const tables = (await q(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY 1`, [schema])).rows
    .map((r) => r.t as string).filter((t) => !EXCLUDED.includes(t));
  const out: Record<string, string> = {};
  for (const t of tables) out[t] = (await q(`SELECT coalesce(md5(string_agg(md5(x::text), ',' ORDER BY md5(x::text))), '') AS h FROM "${schema}"."${t}" x`)).rows[0].h;
  return out;
}
async function dirState(co: Co) {
  return {
    company: (await q(`SELECT id, slug, name, status, "deletedAt" FROM yosched_dir.companies WHERE id = $1`, [co.id])).rows,
    admins: (await q(`SELECT * FROM yosched_dir.company_admins WHERE "companyId" = $1 ORDER BY "loginId"`, [co.id])).rows,
    schedules: (await q(`SELECT id, slug, name, status, "schemaName", "deletedAt", "deletedWithCompany", "erasedAt" FROM yosched_dir.schedules WHERE "companyId" = $1 ORDER BY id`, [co.id])).rows,
  };
}
/** A login's row without updatedAt and sessionVersion, its 2FA key readable (a re-protected key is new bytes). */
async function loginRow(id: string) {
  const { decrypt } = await import("@/lib/crypto");
  const r = (await q(`SELECT * FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0] as Record<string, unknown> | undefined;
  if (!r) return null;
  const { updatedAt: _u, sessionVersion: _s, totpSecret, ...rest } = r;
  return { ...rest, totp: typeof totpSecret === "string" ? decrypt(totpSecret) : null };
}
const groupCount = async (schema: string) => Number((await q(`SELECT count(*)::int n FROM ${schema}.groups`)).rows[0].n);
async function signIn(email: string, password: string, totpCode?: string) {
  await import("@/lib/auth");
  return st.captured!.providers[0].authorize({ email, password, totpCode }) as Promise<Record<string, unknown> | null>;
}
const totpNow = async (secret: string) => (await import("otplib")).generateSync({ secret });
const addGroup = (schema: string, name: string) => q(`INSERT INTO ${schema}.groups (id, name, permissions, level, "updatedAt") VALUES (gen_random_uuid()::text, $1, ARRAY[]::text[], 0, now())`, [name]);

describe("card #753 D2: who may restore a company, and which file", () => {
  it("signed out -> 401, a schedule admin or another company's admin -> 403, BEFORE the file is read; a Company Admin and a Server Admin may check (PLAN test 1)", async () => {
    const co = await setupCompany("auth");
    const { POST } = await import("@/app/api/dir/companies/backup-restore/check/route");
    let read = false;
    const req = () => new Request(`http://t/api/dir/companies/backup-restore/check?companyId=${co.id}`, {
      method: "POST", duplex: "half", headers: { "content-type": "multipart/form-data; boundary=x" },
      body: new ReadableStream({ pull(c) { read = true; c.close(); } }, { highWaterMark: 0 }),
    } as RequestInit);
    as("");
    expect((await POST(req())).status).toBe(401);
    as(co.staff);
    expect((await POST(req())).status).toBe(403);
    as("lother");
    expect((await POST(req())).status).toBe(403);
    expect(read).toBe(false);
    const bytes = await exportOf(co);
    for (const who of [["lca", false], ["ladmin", true]] as const) {
      as(who[0], who[1]);
      const form = new FormData();
      form.set("file", new Blob([new Uint8Array(bytes)]));
      form.set("passphrase", PASS);
      const res = await POST(new Request(`http://t/api/dir/companies/backup-restore/check?companyId=${co.id}`, { method: "POST", body: form }));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.replaced).toEqual(["a-sched", "b-sched"]);
      expect(body.signInDetails).toBe(who[1]);
    }
  }, 180_000);

  it("losing Company Admin between the check and the directory transaction refuses, and nothing changes (PLAN test 1)", async () => {
    const co = await setupCompany("lose");
    const bytes = await exportOf(co, "lca");
    await q(`UPDATE yosched_dir.companies SET name = 'Changed' WHERE id = $1`, [co.id]);
    const before = await dirState(co);
    await expect(restore(co, bytes, "lca", {}, { afterSafety: async () => { await q(`DELETE FROM yosched_dir.company_admins WHERE "companyId" = $1 AND "loginId" = 'lca'`, [co.id]); } }))
      .rejects.toThrow(/administrator/i);
    expect((await dirState(co)).company).toEqual(before.company);
  }, 180_000);

  it("another company's file, another server's file, or a format-1 file -> 409, nothing written (PLAN test 2)", async () => {
    const co = await setupCompany("wrong");
    const other = await setupCompany("wrong2");
    const { CompanyRestoreError } = await mod();
    const before = await dirState(co);
    const cases = [
      await exportOf(other),
      await exportOf(co, "ladmin", (p) => { (p.server as { id: string }).id = "0".repeat(24); }),
    ];
    for (const bytes of cases) {
      const e = await restore(co, bytes).catch((x) => x);
      expect(e).toBeInstanceOf(CompanyRestoreError);
      expect(e.status).toBe(409);
    }
    const f1 = await exportOf(co, "ladmin", (p) => {
      p.packageFormat = 1; delete p.server; delete p.signInDetails; delete (p.company as Record<string, unknown>).id;
      p.logins = (p.logins as Record<string, unknown>[]).map((l) => ({ id: l.id, email: l.email, name: l.name }));
      p.schedules = (p.schedules as Record<string, unknown>[]).map((s) => ({ slug: s.slug, name: s.name, backup: s.backup }));
    });
    const e1 = await restore(co, f1).catch((x) => x);
    expect(e1.status).toBe(409);
    expect(await dirState(co)).toEqual(before);
    expect(safetyFiles(co)).toEqual([]);
  }, 240_000);
});

describe("card #753 D2: restoring a company in place", () => {
  it("a Server Admin: data, name, admins and company-only sign-in come back; a shared login keeps its new password; old sessions end (PLAN test 3)", async () => {
    const co = await setupCompany("rt");
    const hashA = await hashSchema(co.A.schemaName), hashB = await hashSchema(co.B.schemaName);
    const bytes = await exportOf(co);
    await addGroup(co.A.schemaName, "Temp A");
    await addGroup(co.B.schemaName, "Temp B");
    await q(`UPDATE yosched_dir.companies SET name = 'Renamed' WHERE id = $1`, [co.id]);
    await q(`DELETE FROM yosched_dir.company_admins WHERE "companyId" = $1`, [co.id]);
    await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lplain')`, [co.id]);
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = $2, "totpEnabled" = false, "totpSecret" = NULL WHERE id = $1`, [co.staff, HASH.other]);
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = $1 WHERE id = 'lshared'`, [HASH.other]);
    const svBefore = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [co.staff])).rows[0].sessionVersion;
    const out = await restore(co, bytes);
    expect(out.replaced).toEqual(["a-sched", "b-sched"]);
    expect(await hashSchema(co.A.schemaName)).toEqual(hashA);
    expect(await hashSchema(co.B.schemaName)).toEqual(hashB);
    const d = await dirState(co);
    expect(d.company[0].name).toBe("Company rt");
    expect(d.admins.map((a) => a.loginId)).toEqual(["lca"]);
    const staff = await loginRow(co.staff);
    expect(staff).toEqual(expect.objectContaining({ passwordHash: HASH.staff, totpEnabled: true, totp: STAFF_TOTP }));
    expect((await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [co.staff])).rows[0].sessionVersion).toBeGreaterThan(svBefore);
    expect((await q(`SELECT "passwordHash" FROM yosched_dir.logins WHERE id = 'lshared'`)).rows[0].passwordHash).toBe(HASH.other);
    expect(out.unchanged).toEqual(expect.arrayContaining([expect.objectContaining({ email: "user-5@example.com" })]));
    expect(await withFrozenClock(async () => signIn(co.staffEmail, PW.staff, await totpNow(STAFF_TOTP)))).toBeTruthy();
    // PLAN test 8: the next export after a restore passes the validator.
    await expect(exportOf(co)).resolves.toBeInstanceOf(Buffer);
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = $1 WHERE id = 'lshared'`, [HASH.admin]);
  }, 240_000);

  it("a Company Admin: data, name and admins come back; NO sign-in changes; a missing person reported, not made; the restorer stays an admin (PLAN test 3b)", async () => {
    const co = await setupCompany("ca");
    const fileOf = async (by: string) => exportOf(co, by, (p) => { p.companyAdmins = []; });
    const own = await fileOf("lca"), saFile = await fileOf("ladmin");
    await q(`UPDATE ${co.A.schemaName}.users SET "loginId" = NULL WHERE "loginId" = $1`, [co.gone]);
    await q(`UPDATE ${co.B.schemaName}.users SET "loginId" = NULL WHERE "loginId" = $1`, [co.gone]);
    await q(`DELETE FROM yosched_dir.logins WHERE id = $1`, [co.gone]);
    for (const bytes of [own, saFile]) {
      await addGroup(co.A.schemaName, `Temp ${bytes === own ? 1 : 2}`);
      await q(`UPDATE yosched_dir.companies SET name = 'Renamed' WHERE id = $1`, [co.id]);
      await q(`UPDATE yosched_dir.logins SET "passwordHash" = $2 WHERE id = $1`, [co.staff, HASH.other]);
      const staffBefore = await loginRow(co.staff);
      const out = await restore(co, bytes, "lca");
      expect(out.signInDetails).toBe(false);
      expect((await dirState(co)).company[0].name).toBe("Company ca");
      expect(await loginRow(co.staff)).toEqual(staffBefore);
      expect((await q(`SELECT 1 FROM yosched_dir.logins WHERE email = $1`, [co.goneEmail])).rowCount).toBe(0);
      expect(out.missing).toEqual(expect.arrayContaining([expect.objectContaining({ email: co.goneEmail, reason: expect.stringMatching(/Server Admin/) })]));
      expect((await dirState(co)).admins.map((a) => a.loginId)).toEqual(["lca"]);
      expect(await groupCount(co.A.schemaName)).toBe((await groupCount(co.B.schemaName)));
    }
  }, 240_000);

  it("sharedLogins: a Server Admin, another company's admin, and a link in another company's DELETED schedule count as shared; a company-only person doesn't (PLAN test 3c)", async () => {
    const co = await setupCompany("sh");
    const other = await setupCompany("sh2");
    await q(`INSERT INTO ${other.B.schemaName}.users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT 'uplain', 'Plain', id, 'lplain', false, now() FROM ${other.B.schemaName}.groups WHERE name = 'Staff'`);
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = now() WHERE id = $1`, [other.B.id]);
    const { sharedLogins, referencedLogins } = await import("@/lib/directory/login-scope");
    const got = await sharedLogins(pg.admin, co.id, ["ladmin", "lother", "lplain", co.staff, "lshared", "lca"]);
    expect(Object.fromEntries(got)).toEqual({
      ladmin: "a Server Admin", lother: "an administrator of another company", lplain: "in a schedule of another company",
      lshared: "in a schedule of another company", lca: "an administrator of another company",
    });
    expect((await referencedLogins(pg.admin, [co.staff])).has(co.staff)).toBe(true);
    expect((await referencedLogins(pg.admin, ["nobody"])).size).toBe(0);
  }, 180_000);

  it("an erased schedule: made again at a NEW address (new id) or left out; its old address refused; no choice -> 409, nothing changed; one deleted since comes back; one made since is left (PLAN test 4)", async () => {
    const co = await setupCompany("er", ["c-sched"]);
    const C = (await q(`SELECT id, "schemaName" FROM yosched_dir.schedules WHERE "companyId" = $1 AND slug = 'c-sched'`, [co.id])).rows[0];
    await addGroup(C.schemaName, "Only in C");
    const cGroups = await groupCount(C.schemaName);
    const bytes = await exportOf(co);
    const { deleteSchedule } = await import("@/lib/directory/delete");
    const { eraseSchedule } = await import("@/lib/directory/erase");
    await deleteSchedule(await actor("ladmin"), { scheduleId: C.id, confirmName: "C-SCHED" });
    await eraseSchedule(await actor("ladmin"), { scheduleId: C.id, confirmName: "C-SCHED" });
    await deleteSchedule(await actor("ladmin"), { scheduleId: co.A.id, confirmName: "A-SCHED" });
    const { provisionSchedule } = await import("@/lib/directory/provision");
    await provisionSchedule({ companyId: co.id, name: "New", slug: "n-sched", creator: { loginId: "ladmin", name: "Server Admin" } });

    const c1 = await check(co, bytes);
    expect(c1.erased).toEqual([expect.objectContaining({ id: C.id, slug: "c-sched", suggested: "c-sched-restored" })]);
    expect(c1.left).toEqual([expect.objectContaining({ slug: "n-sched" })]);
    expect(c1.broughtBack).toEqual(["a-sched"]);
    const before = await dirState(co);
    const none = await restore(co, bytes).catch((e) => e);
    expect(none.status).toBe(409);
    const old = await restore(co, bytes, "ladmin", { choices: { [C.id]: { slug: "c-sched" } } }).catch((e) => e);
    expect(old.status).toBe(409);
    expect(await dirState(co)).toEqual(before);
    expect(safetyFiles(co)).toEqual([]);

    const left = await restore(co, bytes, "ladmin", { choices: { [C.id]: { leave: true } } });
    expect(left.leftOut).toEqual(["c-sched"]);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.schedules WHERE "companyId" = $1 AND status = 'ready'`, [co.id])).rows[0].n).toBe(3);
    expect((await q(`SELECT "deletedAt" FROM yosched_dir.schedules WHERE id = $1`, [co.A.id])).rows[0].deletedAt).toBeNull();

    const made = await restore(co, bytes, "ladmin", { choices: { [C.id]: { slug: "c-sched-restored" } } });
    expect(made.remade).toEqual([{ slug: "c-sched-restored", from: "c-sched" }]);
    const again = (await q(`SELECT id, "schemaName", status FROM yosched_dir.schedules WHERE "companyId" = $1 AND slug = 'c-sched-restored'`, [co.id])).rows[0];
    expect(again.id).not.toBe(C.id);
    expect(again.status).toBe("ready");
    expect(await groupCount(again.schemaName)).toBe(cGroups);
    expect((await q(`SELECT status FROM yosched_dir.schedules WHERE id = $1`, [C.id])).rows[0].status).toBe("erased");
  }, 300_000);

  it("an erased schedule's data with a column this build doesn't have: the check refuses it before anything is written (review r1 warning)", async () => {
    const co = await setupCompany("ec", ["c-sched"]);
    const C = (await q(`SELECT id FROM yosched_dir.schedules WHERE "companyId" = $1 AND slug = 'c-sched'`, [co.id])).rows[0];
    await addGroup((await q(`SELECT "schemaName" FROM yosched_dir.schedules WHERE id = $1`, [C.id])).rows[0].schemaName, "Only in C");
    const bytes = await exportOf(co, "ladmin", (p) => {
      const s = (p.schedules as { id: string; backup: { tables: Record<string, Record<string, unknown>[]> } }[]).find((x) => x.id === C.id)!;
      s.backup.tables.groups = s.backup.tables.groups.map((g) => ({ ...g, notAColumn: 1 }));
    });
    const { deleteSchedule } = await import("@/lib/directory/delete");
    const { eraseSchedule } = await import("@/lib/directory/erase");
    await deleteSchedule(await actor("ladmin"), { scheduleId: C.id, confirmName: "C-SCHED" });
    await eraseSchedule(await actor("ladmin"), { scheduleId: C.id, confirmName: "C-SCHED" });
    await addGroup(co.A.schemaName, "Here now");
    const a = await hashSchema(co.A.schemaName);
    const before = await dirState(co);
    const choices = { [C.id]: { slug: "c-sched-restored" } };
    await expect(check(co, bytes, "ladmin", choices)).rejects.toThrow(/notAColumn|column/i);
    await expect(restore(co, bytes, "ladmin", { choices })).rejects.toThrow(/notAColumn|column/i);
    expect(await dirState(co)).toEqual(before);
    expect(await hashSchema(co.A.schemaName)).toEqual(a);
    expect(safetyFiles(co)).toEqual([]);
  }, 300_000);

  it("a content fault in the 2nd schedule's data: the check refuses and NOTHING changed, no safety file either (PLAN test 5)", async () => {
    const co = await setupCompany("cf");
    const bytes = await exportOf(co, "ladmin", (p) => {
      const b = (p.schedules as { slug: string; backup: { tables: Record<string, Record<string, unknown>[]> } }[]).find((s) => s.slug === "b-sched")!;
      b.backup.tables.groups[0] = { ...b.backup.tables.groups[0], noSuchColumn: 1 };
    });
    await q(`UPDATE yosched_dir.companies SET name = 'Changed' WHERE id = $1`, [co.id]);
    const before = { d: await dirState(co), a: await hashSchema(co.A.schemaName) };
    await expect(restore(co, bytes)).rejects.toThrow();
    expect({ d: await dirState(co), a: await hashSchema(co.A.schemaName) }).toEqual(before);
    expect(safetyFiles(co)).toEqual([]);
  }, 180_000);
});

describe("card #753 D2: the safety copy and recovery", () => {
  it("a DB fault at the 2nd schedule: the 1st is restored and the result says so; replaying the safety file returns EVERYTHING; a re-added login is removed by its id (PLAN tests 6, 7)", async () => {
    const co = await setupCompany("f6");
    const bytes = await exportOf(co);
    await q(`UPDATE ${co.A.schemaName}.users SET "loginId" = NULL WHERE "loginId" = $1`, [co.gone]);
    await q(`UPDATE ${co.B.schemaName}.users SET "loginId" = NULL WHERE "loginId" = $1`, [co.gone]);
    await q(`DELETE FROM yosched_dir.logins WHERE id = $1`, [co.gone]);
    await addGroup(co.A.schemaName, "After export");
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = $2 WHERE id = $1`, [co.staff, HASH.other]);
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = now() WHERE id = $1`, [co.A.id]);
    const pre = { a: await hashSchema(co.A.schemaName), b: await hashSchema(co.B.schemaName), d: await dirState(co), staff: await loginRow(co.staff) };
    const svPre = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [co.staff])).rows[0].sessionVersion as number;

    let atSafety: { name: string; companyName: string } | null = null;
    const { CompanyRestorePartialError } = await mod();
    const e = await restore(co, bytes, "ladmin", {}, {
      afterSafety: async (name: string) => { atSafety = { name, companyName: (await q(`SELECT name FROM yosched_dir.companies WHERE id = $1`, [co.id])).rows[0].name }; },
      beforeSchedule: async (i: number) => { if (i === 1) throw new Error("injected fault"); },
    }).catch((x) => x);
    expect(e).toBeInstanceOf(CompanyRestorePartialError);
    expect(e.restored).toEqual(["a-sched"]);
    expect(e.message).toMatch(/safety copy/);
    // PLAN test 7: written before any change, opens with the restore's passphrase.
    expect(atSafety!.companyName).toBe("Company f6");
    const safety = await readSafety(co, atSafety!.name);
    const decoded = await (await import("@/lib/backup/format")).decodeBackup(safety, PASS) as { kind: string; created: { id: string; email: string }[] };
    expect(decoded.kind).toBe("company-safety");
    expect(decoded.created.map((c) => c.email)).toEqual([co.goneEmail]);
    const createdId = decoded.created[0].id;
    expect((await q(`SELECT 1 FROM yosched_dir.logins WHERE id = $1`, [createdId])).rowCount).toBe(1);
    expect((await q(`SELECT "deletedAt" FROM yosched_dir.schedules WHERE id = $1`, [co.A.id])).rows[0].deletedAt).toBeNull();

    // A safety copy of this company is refused on another one.
    const other = await setupCompany("f6b");
    expect((await restore(other, safety).catch((x) => x)).status).toBe(409);

    const out = await restore(co, safety);
    expect(out.kind).toBe("safety");
    expect(await hashSchema(co.A.schemaName)).toEqual(pre.a);
    expect(await hashSchema(co.B.schemaName)).toEqual(pre.b);
    expect(await dirState(co)).toEqual(pre.d);
    expect(await loginRow(co.staff)).toEqual(pre.staff);
    expect((await q(`SELECT 1 FROM yosched_dir.logins WHERE id = $1`, [createdId])).rowCount).toBe(0);
    expect(out.removed).toEqual([co.goneEmail]);
    // PLAN round 3 W: sessionVersion = max(current, file) + 1 or more: a session from before is refused.
    const { sessionAccess } = await import("@/lib/require-totp");
    const { getDirEpoch } = await import("@/lib/directory/logins");
    const row = (await q(`SELECT "sessionVersion", "totpEnabled" FROM yosched_dir.logins WHERE id = $1`, [co.staff])).rows[0];
    expect(row.sessionVersion).toBeGreaterThan(svPre);
    const ep = await getDirEpoch();
    expect(sessionAccess({ sv: svPre, ep } as never, row, ep, false)).toBe("signin");
  }, 300_000);

  it("the directory transaction fails: nothing made; an unrelated login later made with that email survives a replay untouched (PLAN test 6b)", async () => {
    const co = await setupCompany("f6c");
    const bytes = await exportOf(co);
    await q(`UPDATE ${co.A.schemaName}.users SET "loginId" = NULL WHERE "loginId" = $1`, [co.gone]);
    await q(`UPDATE ${co.B.schemaName}.users SET "loginId" = NULL WHERE "loginId" = $1`, [co.gone]);
    await q(`DELETE FROM yosched_dir.logins WHERE id = $1`, [co.gone]);
    let name = "";
    await expect(restore(co, bytes, "ladmin", {}, {
      afterSafety: async (n: string) => { name = n; },
      inDirectoryTx: async () => { throw new Error("injected directory fault"); },
    })).rejects.toThrow(/injected/);
    expect((await q(`SELECT 1 FROM yosched_dir.logins WHERE email = $1`, [co.goneEmail])).rowCount).toBe(0);
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "updatedAt") VALUES ('lunrelated', $1, 'Someone Else', $2, now())`, [co.goneEmail, HASH.other]);
    await q(`SET session_replication_role = replica; INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('uunrel', 'Someone Else', 'gstf', 'lunrelated', true, now()); SET session_replication_role = origin;`);
    const before = (await q(`SELECT * FROM yosched_dir.logins WHERE id = 'lunrelated'`)).rows[0];
    const out = await restore(co, await readSafety(co, name));
    expect(out.removed).toEqual([]);
    expect((await q(`SELECT * FROM yosched_dir.logins WHERE id = 'lunrelated'`)).rows[0]).toEqual(before);
    expect(await signIn(co.goneEmail, PW.other)).toBeTruthy();
  }, 300_000);

  it("a login the failed restore made, linked meanwhile in another company's schedule, is kept and listed (PLAN test 6b)", async () => {
    const co = await setupCompany("f6d");
    const bytes = await exportOf(co);
    await q(`UPDATE ${co.A.schemaName}.users SET "loginId" = NULL WHERE "loginId" = $1`, [co.gone]);
    await q(`UPDATE ${co.B.schemaName}.users SET "loginId" = NULL WHERE "loginId" = $1`, [co.gone]);
    await q(`DELETE FROM yosched_dir.logins WHERE id = $1`, [co.gone]);
    let name = "";
    await restore(co, bytes, "ladmin", {}, { afterSafety: async (n: string) => { name = n; }, beforeSchedule: async (i: number) => { if (i === 1) throw new Error("fault"); } }).catch(() => {});
    const made = (await q(`SELECT id FROM yosched_dir.logins WHERE email = $1`, [co.goneEmail])).rows[0].id as string;
    await q(`SET session_replication_role = replica; INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('ukeep', 'Keep', 'gstf', '${made}', true, now()); SET session_replication_role = origin;`);
    const out = await restore(co, await readSafety(co, name));
    expect(out.kept).toEqual([expect.objectContaining({ email: co.goneEmail })]);
    expect((await q(`SELECT 1 FROM yosched_dir.logins WHERE id = $1`, [made])).rowCount).toBe(1);
    await q(`DELETE FROM public.users WHERE id = 'ukeep'`);
  }, 300_000);

  it("recovery of recovery: replaying the safety copy a replay wrote brings back the state the replay replaced (PLAN test 6c)", async () => {
    const co = await setupCompany("f6e");
    const bytes = await exportOf(co);
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = now() WHERE id = $1`, [co.A.id]);
    await q(`UPDATE ${co.A.schemaName}.users SET "loginId" = NULL WHERE "loginId" = $1`, [co.gone]);
    await q(`UPDATE ${co.B.schemaName}.users SET "loginId" = NULL WHERE "loginId" = $1`, [co.gone]);
    await q(`DELETE FROM yosched_dir.logins WHERE id = $1`, [co.gone]);
    await q(`UPDATE yosched_dir.logins SET "failedAttempts" = 2, "lockedUntil" = NULL WHERE id = $1`, [co.staff]);
    let first = "";
    await restore(co, bytes, "ladmin", {}, { afterSafety: async (n: string) => { first = n; }, beforeSchedule: async (i: number) => { if (i === 1) throw new Error("fault"); } }).catch(() => {});
    // State S: changed after the failed restore. The login it made (for the person deleted since the backup)
    // and an existing one carry a lockout and a creation time of their own: the replays keep every saved field.
    const made = (await q(`SELECT id FROM yosched_dir.logins WHERE email = $1`, [co.goneEmail])).rows[0].id as string;
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = $2, "failedAttempts" = 3, "lockedUntil" = '2031-01-02T03:04:05Z' WHERE id = $1`, [co.staff, HASH.other]);
    await q(`UPDATE yosched_dir.logins SET "failedAttempts" = 4, "lockedUntil" = '2031-02-03T04:05:06Z', "createdAt" = '2020-05-06T07:08:09Z' WHERE id = $1`, [made]);
    await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lplain')`, [co.id]);
    await addGroup(co.B.schemaName, "In S");
    const S = { a: await hashSchema(co.A.schemaName), b: await hashSchema(co.B.schemaName), d: await dirState(co), staff: await loginRow(co.staff), made: await loginRow(made) };
    const before = safetyFiles(co);
    const undo = await restore(co, await readSafety(co, first));
    expect(undo.removed).toEqual([co.goneEmail]);
    expect(await loginRow(made)).toBeNull();
    expect(await loginRow(co.staff)).toMatchObject({ failedAttempts: 2, lockedUntil: null });
    const second = safetyFiles(co).filter((n) => !before.includes(n));
    expect(second).toHaveLength(1);
    expect((await q(`SELECT "deletedAt" FROM yosched_dir.schedules WHERE id = $1`, [co.A.id])).rows[0].deletedAt).not.toBeNull();
    await restore(co, await readSafety(co, second[0]));
    expect(await hashSchema(co.A.schemaName)).toEqual(S.a);
    expect(await hashSchema(co.B.schemaName)).toEqual(S.b);
    expect(await dirState(co)).toEqual(S.d);
    expect(await loginRow(co.staff)).toEqual(S.staff);
    expect(await loginRow(made)).toEqual(S.made);
  }, 400_000);

  it("safety copies are listed for the company, pruned by keepSafety keeping the newest, and a replayed one is never pruned by its own replay (PLAN test 7)", async () => {
    const co = await setupCompany("kp");
    const bytes = await exportOf(co);
    await q(`INSERT INTO yosched_dir.server_backup_settings (id, "keepSafety", "updatedAt") VALUES ('default', 2, now()) ON CONFLICT (id) DO UPDATE SET "keepSafety" = 2`);
    try {
      for (let i = 0; i < 3; i++) await restore(co, bytes);
      const files = safetyFiles(co);
      expect(files).toHaveLength(2);
      const { listCompanySafety } = await mod();
      expect((await listCompanySafety(co.id)).map((f) => f.name)).toEqual([...files].reverse());
      await q(`UPDATE yosched_dir.server_backup_settings SET "keepSafety" = 1 WHERE id = 'default'`);
      const oldest = files[0];
      as("lca");
      const { GET, POST } = await import("@/app/api/dir/companies/backup-restore/route");
      const listed = await (await GET(new Request(`http://t/api/dir/companies/backup-restore?companyId=${co.id}`))).json();
      expect(listed.files.map((f: { name: string }) => f.name)).toEqual([...files].reverse());
      const form = new FormData();
      form.set("saved", oldest);
      form.set("passphrase", PASS);
      const res = await POST(new Request(`http://t/api/dir/companies/backup-restore?companyId=${co.id}`, { method: "POST", body: form }));
      expect(res.status).toBe(200);
      const after = safetyFiles(co);
      expect(after).toContain(oldest);
      expect(after).toContain((await res.json()).safetyFile);
    } finally {
      await q(`UPDATE yosched_dir.server_backup_settings SET "keepSafety" = 10 WHERE id = 'default'`);
    }
  }, 400_000);
});

describe("card #753 D2: the restore and an erase, one after the other (PLAN round 2 W)", () => {
  async function deletedSchedule(co: Co, slug: string) {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const s = await provisionSchedule({ companyId: co.id, name: slug.toUpperCase(), slug, creator: { loginId: "ladmin", name: "Server Admin" } });
    const { deleteSchedule } = await import("@/lib/directory/delete");
    await deleteSchedule(await actor("ladmin"), { scheduleId: s.id, confirmName: slug.toUpperCase() });
    return s;
  }
  const eraseInRoute = async (id: string, name: string, hooks = {}) => {
    const { gateFor, DIRECTORY_GATE } = await import("@/lib/write-gate");
    const { eraseSchedule } = await import("@/lib/directory/erase");
    // A second Server Admin erases: the restore ends the restorer's own sessions (they are in its schedules).
    const a = await actor("lsa2");
    return gateFor(DIRECTORY_GATE).shared(() => eraseSchedule(a, { scheduleId: id, confirmName: name }, hooks));
  };

  it("an erase started first: the restore waits, then both finish", async () => {
    const co = await setupCompany("w1");
    const d = await deletedSchedule(co, "d-sched");
    const bytes = await exportOf(co);
    let release!: () => void;
    const paused = new Promise<void>((r) => { release = r; });
    let reached!: () => void;
    const at = new Promise<void>((r) => { reached = r; });
    const erase = eraseInRoute(d.id, "D-SCHED", { beforeWrite: async () => { reached(); await paused; } });
    await at;
    let restored = false;
    const run = restore(co, bytes).then((r) => { restored = true; return r; });
    await new Promise((r) => setTimeout(r, 1500));
    expect(restored).toBe(false);
    release();
    await erase;
    const out = await run;
    expect(out.replaced).toEqual(["a-sched", "b-sched"]);
    expect((await q(`SELECT status FROM yosched_dir.schedules WHERE id = $1`, [d.id])).rows[0].status).toBe("erased");
  }, 300_000);

  it("the restore started first: the erase waits, then both finish", async () => {
    const co = await setupCompany("w2");
    const d = await deletedSchedule(co, "d-sched");
    const bytes = await exportOf(co);
    let release!: () => void;
    const paused = new Promise<void>((r) => { release = r; });
    let reached!: () => void;
    const at = new Promise<void>((r) => { reached = r; });
    const run = restore(co, bytes, "ladmin", {}, { afterLocks: async () => { reached(); await paused; } });
    await at;
    let erased = false;
    const erase = eraseInRoute(d.id, "D-SCHED").then(() => { erased = true; });
    await new Promise((r) => setTimeout(r, 1500));
    expect(erased).toBe(false);
    release();
    expect((await run).replaced).toEqual(["a-sched", "b-sched"]);
    await erase;
    expect((await q(`SELECT status FROM yosched_dir.schedules WHERE id = $1`, [d.id])).rows[0].status).toBe("erased");
  }, 300_000);
});

describe("card #796 S1: files locked to the server key and a company key restore through the real routes", () => {
  const KPASS = "a key passphrase long enough";
  async function keys() {
    const { createBackupKey } = await import("@/lib/backup/format");
    const mk = async (day: string) => {
      const k = await createBackupKey(KPASS, { N: 1024, createdAt: new Date(`${day}T01:00:00Z`) });
      return { file: k.keyFile, info: { publicKey: k.publicKey, keyId: k.keyId, keyCreatedAt: k.createdAt } };
    };
    return { server: await mk("2026-11-17"), company: await mk("2026-12-01"), other: await mk("2026-10-05") };
  }
  const post = async (route: "check" | "restore", co: Co, bytes: Buffer, keyFile?: Buffer, pass = KPASS) => {
    const m = route === "check"
      ? await import("@/app/api/dir/companies/backup-restore/check/route")
      : await import("@/app/api/dir/companies/backup-restore/route");
    const form = new FormData();
    form.set("file", new Blob([new Uint8Array(bytes)]));
    form.set("passphrase", pass);
    if (keyFile) form.set("keyfile", new Blob([new Uint8Array(keyFile)]), "k.yosched-key");
    const url = `http://t/api/dir/companies/backup-restore${route === "check" ? "/check" : ""}?companyId=${co.id}`;
    return m.POST(new Request(url, { method: "POST", body: form }));
  };

  it("a format-3 company file (identity only, as the company job will write it) opens with either key on check and restore; a key file is asked for; a foreign key is refused", async () => {
    const co = await setupCompany("k3");
    const k = await keys();
    const { buildCompanyPackage } = await import("@/lib/directory/company-package");
    const { encodeMultiKeyBackup } = await import("@/lib/backup/format");
    // The company job (S4) builds the package with no sign-in details (owner decision #117), locked to both keys.
    const pkg = await buildCompanyPackage({ companyId: co.id, actorLoginId: "lca" });
    expect((pkg as { signInDetails?: unknown }).signInDetails).toBe(false);
    const bytes = await encodeMultiKeyBackup(pkg, [k.server.info, k.company.info]);
    as("lca");
    const noKey = await post("check", co, bytes);
    expect(noKey.status).toBe(422);
    expect((await noKey.json()).error).toMatch(/needs a key file.*2026-11-17.*2026-12-01/);
    const wrong = await post("check", co, bytes, k.other.file);
    expect(wrong.status).toBe(422);
    expect((await wrong.json()).error).toMatch(/doesn't fit this backup/);
    for (const key of [k.server.file, k.company.file]) {
      const r = await post("check", co, bytes, key);
      expect(r.status).toBe(200);
      expect((await r.json()).replaced).toEqual(["a-sched", "b-sched"]);
    }
    await q(`UPDATE yosched_dir.companies SET name = 'Changed' WHERE id = $1`, [co.id]);
    const done = await post("restore", co, bytes, k.company.file);
    expect(done.status).toBe(200);
    expect((await q(`SELECT name FROM yosched_dir.companies WHERE id = $1`, [co.id])).rows[0].name).toBe("Company k3");
    // A Server Admin restores the same file with the server's key.
    await q(`UPDATE yosched_dir.companies SET name = 'Changed' WHERE id = $1`, [co.id]);
    as("ladmin", true);
    expect((await post("restore", co, bytes, k.server.file)).status).toBe(200);
    expect((await q(`SELECT name FROM yosched_dir.companies WHERE id = $1`, [co.id])).rows[0].name).toBe("Company k3");
  }, 300_000);

  it("a format-3 schedule file (the schedule job's own snapshot, locked to both keys) restores through the schedule restore route with either key", async () => {
    const co = await setupCompany("k3s");
    const k = await keys();
    const { snapshotPayload } = await import("@/lib/backup/service");
    const { runInScheduleId } = await import("@/lib/schedule-context");
    const { encodeMultiKeyBackup } = await import("@/lib/backup/format");
    const payload = await runInScheduleId(co.A.id, () => snapshotPayload());
    const bytes = await encodeMultiKeyBackup(payload, [k.server.info, k.company.info]);
    const before = await hashSchema(co.A.schemaName);
    const { POST } = await import("@/app/api/dir/schedules/backup-restore/route");
    const { CONFIRM_WORD } = await import("@/lib/backup/reminder");
    const send = (key?: Buffer) => {
      const form = new FormData();
      form.set("file", new Blob([new Uint8Array(bytes)]));
      form.set("passphrase", KPASS);
      form.set("confirm", CONFIRM_WORD);
      if (key) form.set("keyfile", new Blob([new Uint8Array(key)]), "k.yosched-key");
      return POST(new Request(`http://t/api/dir/schedules/backup-restore?scheduleId=${co.A.id}`, { method: "POST", body: form }));
    };
    as("lca");
    expect((await send()).status).toBe(422);
    expect((await send(k.other.file)).status).toBe(422);
    await q(`UPDATE ${co.A.schemaName}.groups SET name = 'Changed' WHERE name = 'Staff'`);
    expect((await send(k.company.file)).status).toBe(200);
    expect(await hashSchema(co.A.schemaName)).toEqual(before);
    await q(`UPDATE ${co.A.schemaName}.groups SET name = 'Changed' WHERE name = 'Staff'`);
    as("ladmin", true);
    expect((await send(k.server.file)).status).toBe(200);
    expect(await hashSchema(co.A.schemaName)).toEqual(before);
  }, 300_000);
});
