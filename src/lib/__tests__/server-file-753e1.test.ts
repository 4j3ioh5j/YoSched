import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { withFrozenClock } from "./fixtures/frozen-clock";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import { mkdtempSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import { SCHEDULE_MIGRATIONS } from "@/lib/directory/schedule-migrations.generated";

// Card #753 slice E1 (PLAN approved #5136): the server backup is ONE file: the logins backup (the directory
// part) and one company section per company, laid out as a company package. The automatic server job and the
// download write it; sign-ins, one company or one schedule restore from it; first run and rebuild take its
// directory part. On a REAL Postgres (a private embedded server; never the live one), backups in a private folder.

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "ef".repeat(32);
  process.env.AUTH_URL = "https://marker-753g.example"; // slice G: the public address must never ride a backup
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
let root: string;
const PASS = "a passphrase long enough";
const TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const PW = { admin: "pw-admin-1", only: "pw-only-2" };
const HASH = { admin: hashSync(PW.admin, 4), only: hashSync(PW.only, 4), other: hashSync("pw-other-3", 4) };
/** Never in a backup, or rewritten by every restore (backup_status), or re-encrypted (email_settings: compared readable). */
const EXCLUDED = ["login_logs", "user_activity", "backup_status", "_prisma_migrations", "auth_state", "email_settings"];
const T = 600_000;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { st.who = { loginId, isServerAdmin }; };

type Ref = { id: string; schemaName: string };
const W = {} as {
  MAIN: string; FIRST: Ref; cx: string; cy: string;
  A: Ref; B: Ref; C: Ref; X: Ref; D: Ref; E: Ref;
};
/** The file made by test 1 (the source server), and every schedule's tables as they were when it was made. */
let F: Record<string, unknown>;
let H0: Record<string, Record<string, string>>;

const actor = async (loginId = "ladmin") => {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [loginId])).rows[0].sessionVersion as number;
  return { loginId, sv, ep: await getDirEpoch() };
};
const sb = () => import("@/lib/backup/server-backup");
const sr = () => import("@/lib/backup/server-restore");
const enc = async (p: unknown) => (await import("@/lib/backup/format")).encodeBackup(p, PASS, { N: 1024 });
const clone = <V,>(v: V): V => JSON.parse(JSON.stringify(v)) as V;
/** This server's directory migrations, as the file's directory part recorded them. */
const dirApplied = async (): Promise<string[]> => (F.directory as { migrations: string[] }).migrations;

async function hashSchema(schema: string): Promise<Record<string, string>> {
  const tables = (await q(`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE' ORDER BY 1`, [schema])).rows
    .map((r) => r.t as string).filter((t) => !EXCLUDED.includes(t));
  const out: Record<string, string> = {};
  for (const t of tables) out[t] = (await q(`SELECT coalesce(md5(string_agg(md5(x::text), ',' ORDER BY md5(x::text))), '') AS h FROM "${schema}"."${t}" x`)).rows[0].h;
  return out;
}
const all = () => [W.FIRST, W.A, W.B, W.C, W.X, W.D, W.E];
async function hashAll(): Promise<Record<string, Record<string, string>>> {
  const out: Record<string, Record<string, string>> = {};
  for (const r of all()) {
    const live = (await q(`SELECT "status" FROM yosched_dir.schedules WHERE id = $1`, [r.id])).rows[0]?.status;
    if (live && live !== "erased") out[r.id] = await hashSchema(r.schemaName);
  }
  return out;
}
async function mailPassword(schema: string): Promise<string | null> {
  const { decrypt } = await import("@/lib/crypto");
  const p = (await q(`SELECT password FROM "${schema}".email_settings WHERE id = 'default'`)).rows[0]?.password as string | null | undefined;
  return p ? decrypt(p) : null;
}
/** Every login row without its session version and updatedAt, the two-factor key readable. */
async function loginRows(): Promise<Record<string, unknown>[]> {
  const { decrypt } = await import("@/lib/crypto");
  return (await q(`SELECT * FROM yosched_dir.logins ORDER BY id`)).rows.map((r: Record<string, unknown>) => {
    const { updatedAt: _u, sessionVersion: _s, totpSecret, ...rest } = r;
    return { ...rest, totp: typeof totpSecret === "string" ? decrypt(totpSecret) : null };
  });
}
const sv = async (id: string) => Number((await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion);
const addGroup = (schema: string, name: string) => q(`INSERT INTO "${schema}".groups (id, name, permissions, level, "updatedAt") VALUES (gen_random_uuid()::text, $1, ARRAY[]::text[], 0, now())`, [name]);
const filesIn = (dir: string) => { try { return readdirSync(dir).filter((n) => n.endsWith(".yosched-backup")).sort(); } catch { return []; } };
async function signIn(email: string, password: string, totpCode?: string) {
  await import("@/lib/auth");
  return st.captured!.providers[0].authorize({ email, password, totpCode }) as Promise<Record<string, unknown> | null>;
}
const totpNow = async () => (await import("otplib")).generateSync({ secret: TOTP });
type Section = { company: { id: string }; server: { id: string; name: string }; logins: { id: string; signIn?: { passwordHash: string | null } }[]; schedules: { id: string; backup: { migrations: string[]; tables: Record<string, Record<string, unknown>[]> } }[] };
const sections = (f: Record<string, unknown>) => f.companies as Section[];
const section = (f: Record<string, unknown>, companyId: string) => sections(f).find((s) => s.company.id === companyId)!;

async function startSource(): Promise<void> {
  pg = await startTestPg(["public"]);
  await q(`DELETE FROM public."_prisma_migrations"`);
  for (const mg of SCHEDULE_MIGRATIONS) await q(`INSERT INTO public."_prisma_migrations" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (gen_random_uuid()::text, $1, now(), $2, 1)`, [mg.checksum, mg.name]);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
}
async function stopServer(): Promise<void> {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  const { forgetScheduleList } = await import("@/lib/directory/schedules");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
  forgetScheduleList();
}

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "yosched-e1-"));
  process.env.YOSCHED_BACKUP_DIR = root;
  await startSource();
  const first = (await q(`SELECT id, "companyId", "schemaName" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0];
  W.MAIN = first.companyId; W.FIRST = { id: first.id, schemaName: "public" };
  const { encrypt } = await import("@/lib/crypto");
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "totpSecret", "totpEnabled", "mustChangePassword", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, 4, $1, NULL, false, false, now()),
    ('lsa2', 'user-2@example.com', 'Second Admin', true, 0, $1, NULL, false, false, now()),
    ('lca', 'user-3@example.com', 'Company Admin', false, 0, $3, NULL, false, false, now()),
    ('lshared', 'user-4@example.com', 'Shared Person', false, 2, $3, NULL, false, false, now()),
    ('lonly', 'user-5@example.com', 'Only X', false, 3, $2, $4, true, false, now()),
    ('ldel', 'user-6@example.com', 'Only In C', false, 0, $3, NULL, false, true, now()),
    ('ly', 'user-7@example.com', 'Only In Y', false, 0, $3, NULL, false, false, now()),
    ('lplain', 'user-8@example.com', 'Plain Person', false, 0, $3, NULL, false, false, now())`, [HASH.admin, HASH.only, HASH.other, encrypt(TOTP)]);
  await q(`SET session_replication_role = replica;
    INSERT INTO public.groups (id, name, permissions, level, "updatedAt") VALUES
      ('gadm', 'Admin', ARRAY['data:backup','users:view','users:edit'], 3, now()), ('gstf', 'Staff', ARRAY['schedule:view'], 0, now());
    INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES
      ('uadm', 'Server Admin', 'gadm', 'ladmin', true, now()), ('ush', 'Shared Person', 'gstf', 'lshared', true, now());
    SET session_replication_role = origin;`);

  // Company X: A, B (ready), C and X (deleted), D (being rebuilt). Company Y (deleted): E.
  W.cx = "cx"; W.cy = "cy";
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ('cx', 'co-x', 'Company X', 'active', now()), ('cy', 'co-y', 'Company Y', 'active', now())`);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ('cx', 'lca')`);
  // Card #796: company X has its own verified backup key (and a new one waiting to be checked) and chosen
  // settings; company Y (deleted below) has settings never chosen.
  const ck = await (await import("@/lib/backup/format")).createBackupKey(PASS, { N: 1024, createdAt: new Date("2026-12-01T01:00:00Z") });
  await q(`INSERT INTO yosched_dir.company_backup_keys ("companyId", "publicKey", "keyId", "keyCreatedAt", "verifiedAt", "pendingPublicKey", "pendingKeyId", "pendingKeyCreatedAt")
    VALUES ('cx', $1, $2, '2026-12-01 01:00:00', '2026-12-02 01:00:00', 'PENDING', 'fedcba9876543210', '2026-12-05 01:00:00')`, [ck.publicKey, ck.keyId]);
  await q(`INSERT INTO yosched_dir.company_backup_settings ("companyId", "autoEnabled", "autoChosenAt", "autoTime", "timeZone", "keepDaily", "keepWeekly", "keepMonthly")
    VALUES ('cx', false, '2026-12-03 01:00:00', '03:30', 'America/Chicago', 5, 2, 6), ('cy', true, NULL, NULL, NULL, 7, 4, 12)`);
  await (await import("@/lib/backup/server-rows")).ensureServerBackupRows();
  await q(`UPDATE yosched_dir.server_backup_settings SET "autoChosenAt" = '2026-11-17 02:00:00'`);
  const { provisionSchedule } = await import("@/lib/directory/provision");
  const mk = async (companyId: string, slug: string): Promise<Ref> => {
    const s = await provisionSchedule({ companyId, name: slug.toUpperCase(), slug, creator: { loginId: "ladmin", name: "Server Admin" } });
    return { id: s.id, schemaName: s.schemaName };
  };
  W.A = await mk("cx", "a-sched"); W.B = await mk("cx", "b-sched"); W.C = await mk("cx", "c-sched"); W.X = await mk("cx", "x-sched"); W.D = await mk("cx", "d-sched");
  W.E = await mk("cy", "e-sched");
  const link = async (s: Ref, uid: string, login: string, group: string) =>
    q(`INSERT INTO "${s.schemaName}".users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT $1, $2, id, $2, true, now() FROM "${s.schemaName}".groups WHERE name = $3`, [uid, login, group]);
  for (const s of [W.A, W.B]) { await link(s, "uonly", "lonly", "Staff"); await link(s, "uca", "lca", "Admin"); }
  await link(W.A, "ush", "lshared", "Staff");
  await link(W.C, "udel", "ldel", "Staff"); await link(W.C, "uca", "lca", "Admin");
  await link(W.X, "uca", "lca", "Admin");
  await link(W.E, "uy", "ly", "Admin");
  for (const s of all()) await addGroup(s.schemaName, `Team of ${s.id}`);
  await q(`INSERT INTO "${W.A.schemaName}".email_settings (id, enabled, host, password, "updatedAt") VALUES ('default', true, 'smtp.example.com', $1, now())
    ON CONFLICT (id) DO UPDATE SET enabled = true, host = EXCLUDED.host, password = EXCLUDED.password`, [encrypt("smtp-secret")]);
  const del = await import("@/lib/directory/delete");
  await del.deleteSchedule(await actor(), { scheduleId: W.C.id, confirmName: "C-SCHED" });
  await del.deleteSchedule(await actor(), { scheduleId: W.X.id, confirmName: "X-SCHED" });
  await del.deleteCompany(await actor(), { companyId: "cy", confirmName: "Company Y" });
  await q(`UPDATE yosched_dir.schedules SET status = 'rebuilding' WHERE id = $1`, [W.D.id]);
  (await import("@/lib/directory/schedules")).forgetScheduleList();
}, T);

afterAll(async () => {
  await stopServer();
}, 180_000);

/** Card #796: the company backup rows, as plain values. */
async function companyBackupRows() {
  const keys = (await q(`SELECT "companyId", "keyId", to_char("keyCreatedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "keyCreatedAt", to_char("verifiedAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "verifiedAt", "pendingKeyId" FROM yosched_dir.company_backup_keys ORDER BY 1`)).rows;
  const settings = (await q(`SELECT "companyId", "autoEnabled", to_char("autoChosenAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS "autoChosenAt", "autoTime", "timeZone", "keepDaily", "keepWeekly", "keepMonthly" FROM yosched_dir.company_backup_settings ORDER BY 1`)).rows;
  return { keys, settings };
}

describe("card #753 E1: the server file", () => {
  it("holds the directory part and one section per company, deleted ones included; not-ready schedules are listed, not saved; the SMTP password is kept (PLAN test 1)", async () => {
    const { buildServerBackup, validateServerBackup } = await sb();
    F = clone(await buildServerBackup()) as unknown as Record<string, unknown>;
    H0 = await hashAll();
    expect(F.kind).toBe("server-backup");
    expect(F.serverBackupFormat).toBe(1);
    const me = (await q(`SELECT "serverId" AS id, "serverName" AS name FROM yosched_dir.server_settings WHERE id = 'default'`)).rows[0];
    expect(F.server).toEqual({ id: me.id, name: me.name });
    expect((F.directory as { kind: string }).kind).toBe("directory");
    expect(sections(F).map((s) => s.company.id).sort()).toEqual([W.MAIN, "cx", "cy"].sort());
    expect(section(F, "cx").schedules.map((s) => s.id).sort()).toEqual([W.A.id, W.B.id, W.C.id, W.X.id].sort()); // deleted ones in, D out
    expect(section(F, "cy").schedules.map((s) => s.id)).toEqual([W.E.id]);
    expect(F.notIncluded).toEqual([{ scheduleId: W.D.id, companyId: "cx", slug: "d-sched", name: "D-SCHED", status: "rebuilding" }]);
    // Every section login equals the directory part's row (one read for every login in the file).
    const dirLogins = new Map(((F.directory as { tables: { logins: Record<string, unknown>[] } }).tables.logins).map((l) => [l.id as string, l]));
    for (const s of sections(F)) {
      for (const l of s.logins) expect(l.signIn!.passwordHash).toBe(dirLogins.get(l.id)!.passwordHash);
    }
    expect(section(F, "cx").logins.map((l) => l.id).sort()).toEqual(["lca", "ldel", "ladmin", "lonly", "lshared"].sort()); // ladmin: each new schedule's first administrator
    const a = section(F, "cx").schedules.find((s) => s.id === W.A.id)!;
    // As stored (a schedule's own backup keeps it the same way: protected with this server's key).
    const stored = (await q(`SELECT password FROM "${W.A.schemaName}".email_settings WHERE id = 'default'`)).rows[0].password;
    expect(a.backup.tables.email_settings[0]).toMatchObject({ password: stored, enabled: true });
    expect((await import("@/lib/crypto")).decrypt(String(stored))).toBe("smtp-secret");
    expect(() => validateServerBackup(clone(F), (F.directory as { migrations: string[] }).migrations)).not.toThrow();
  }, T);

  it("holds no trace of the server's public address: company and schedule addresses stay relative to the server (card #753 slice G, PLAN T6)", async () => {
    const { publicAddress } = await import("@/lib/public-address");
    expect(publicAddress()?.origin).toBe("https://marker-753g.example"); // the address is set while the file is made
    const text = JSON.stringify(F);
    expect(text).not.toContain("marker-753g");
    // Each company's own details and each schedule's address are names and slugs, never an absolute address.
    for (const s of sections(F)) expect(JSON.stringify(s.company)).not.toMatch(/https?:\/\//);
    const slugs: string[] = [];
    const walk = (v: unknown): void => {
      if (Array.isArray(v)) { v.forEach(walk); return; }
      if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { if (k === "slug" && typeof x === "string") slugs.push(x); else walk(x); }
    };
    walk(F);
    expect(slugs).toEqual(expect.arrayContaining(["co-x", "co-y", "d-sched"]));
    for (const slug of slugs) expect(slug).not.toMatch(/[/:]/);
  }, T);

  it("a schedule that changes during the build: one retry, then a good file; a second change fails; over the size limit nothing is made (PLAN test 2)", async () => {
    const { buildServerBackup, ServerBackupChangedError, ServerBackupTooBigError } = await sb();
    const setStatus = (id: string, s: string) => q(`UPDATE yosched_dir.schedules SET status = $2 WHERE id = $1`, [id, s]);
    let attempts = 0;
    const once = await buildServerBackup({ afterDirectory: async (attempt) => { attempts = attempt + 1; if (attempt === 0) await setStatus(W.B.id, "rebuilding"); } });
    expect(attempts).toBe(2);
    expect((once.notIncluded as { scheduleId: string }[]).map((n) => n.scheduleId).sort()).toEqual([W.B.id, W.D.id].sort());
    await setStatus(W.B.id, "ready");
    await expect(buildServerBackup({ afterDirectory: async (attempt) => { await setStatus(attempt === 0 ? W.B.id : W.A.id, "rebuilding"); } }))
      .rejects.toBeInstanceOf(ServerBackupChangedError);
    await setStatus(W.A.id, "ready"); await setStatus(W.B.id, "ready");
    const e = await buildServerBackup({ maxBytes: 1000 }).catch((x) => x);
    expect(e).toBeInstanceOf(ServerBackupTooBigError);
    expect(e.message).toMatch(/too big for one file/);
    // The automatic job records it as its error and writes nothing.
    const { serverJobDeps } = await import("@/lib/backup/server-auto");
    const { runAutoBackup } = await import("@/lib/backup/auto-job");
    const { createServerPendingKey, verifyServerPendingKey } = await import("@/lib/backup/server-auto");
    const { keyFile } = await createServerPendingKey(await actor(), PASS);
    await verifyServerPendingKey(await actor(), keyFile, PASS);
    const before = filesIn(path.join(root, "directory"));
    expect(await runAutoBackup({ ...serverJobDeps(), buildPayload: () => buildServerBackup({ maxBytes: 1000 }) as never })).not.toBe("ok");
    expect(filesIn(path.join(root, "directory"))).toEqual(before);
    expect((await q(`SELECT "lastAutoError" FROM yosched_dir.server_backup_status`)).rows[0].lastAutoError).toMatch(/too big for one file/);
    // The real job writes a server file into the logins folder, locked with the server's key (due again: the
    // failed attempt above is forgotten).
    await q(`UPDATE yosched_dir.server_backup_status SET "lastAutoAttemptAt" = NULL, "lastAutoSuccessAt" = NULL`);
    expect(await runAutoBackup(serverJobDeps())).toBe("ok");
    const made = filesIn(path.join(root, "directory")).filter((n) => n.startsWith("YoSched auto "));
    expect(made).toHaveLength(1);
    const { decodeBackup } = await import("@/lib/backup/format");
    const opened = (await decodeBackup(await readFile(path.join(root, "directory", made[0])), PASS, { keyFile })) as Record<string, unknown>;
    expect(opened.kind).toBe("server-backup");
    await q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE id = $1`, [W.D.id]); // D is done from here on
    (await import("@/lib/directory/schedules")).forgetScheduleList();
  }, T);

  it("the validator refuses every inconsistency with its sentence; every other restore refuses a server file (PLAN test 5)", async () => {
    const { validateServerBackup } = await sb();
    const { BackupConflictError, BackupFileError } = await import("@/lib/backup/format");
    const applied = await dirApplied();
    const bad = (edit: (f: Record<string, unknown>) => void) => { const f = clone(F); edit(f); return () => validateServerBackup(f, applied); };
    expect(bad((f) => { section(f, "cx").company.id = "zzz"; })).toThrow(/company the file's sign-ins part doesn't list/);
    expect(bad((f) => {
      // X (its people: lca and ladmin) filed under the first company, with lca listed there too.
      const cx = section(f, "cx"), main = section(f, W.MAIN);
      const i = cx.schedules.findIndex((s) => s.id === W.X.id);
      main.schedules.push(cx.schedules.splice(i, 1)[0]);
      main.logins.push(cx.logins.find((l) => l.id === "lca")!);
    })).toThrow(/schedule .* another company/);
    expect(bad((f) => { section(f, "cx").logins[0].signIn!.passwordHash = "changed"; })).toThrow(/sign-in details .* differ/);
    expect(bad((f) => { section(f, "cx").server.id = "0".repeat(24); })).toThrow(/server/);
    expect(bad((f) => { sections(f).push(clone(section(f, "cx"))); })).toThrow(/twice/);
    expect(bad((f) => { (f.notIncluded as unknown[]).push({ scheduleId: W.A.id, companyId: "cx", slug: "a-sched", name: "A", status: "rebuilding" }); })).toThrow(/both/);
    expect(bad((f) => { (f.notIncluded as { status: string }[])[0].status = "ready"; })).toThrow(BackupFileError);
    expect(bad((f) => { f.serverBackupFormat = 2; })).toThrow(BackupConflictError);
    expect(bad((f) => { f.extra = 1; })).toThrow(BackupFileError);
    // Review r1 WARNING: complete coverage. No company section at all, a company's section missing, or a saved
    // schedule missing from its section: refused (every ready schedule the sign-ins part lists is saved).
    expect(bad((f) => { f.companies = []; })).toThrow(/missing a company/);
    expect(bad((f) => { f.companies = sections(f).filter((s) => s.company.id !== "cy"); })).toThrow(/missing a company/);
    expect(bad((f) => { const cx = section(f, "cx"); cx.schedules = cx.schedules.filter((s) => s.id !== W.B.id); })).toThrow(/missing a schedule/);
    // Every other validator names it.
    const { validatePayload } = await import("@/lib/backup/tables");
    const { validateDirectoryPayload } = await import("@/lib/backup/directory");
    const { validateCompanyPackage } = await import("@/lib/directory/company-package");
    const { validatePackage } = await import("@/lib/directory/schedule-package");
    expect(() => validatePayload(clone(F), [], [])).toThrow(/Admin › Server/);
    expect(() => validateDirectoryPayload(clone(F), [])).toThrow(/Admin › Server/);
    expect(() => validateCompanyPackage(clone(F))).toThrow(/Admin › Server/);
    expect(() => validatePackage(clone(F))).toThrow(/Admin › Server/);
    expect(() => validateDirectoryPayload({ kind: "company-safety" }, [])).toThrow(/safety copy/);
  }, T);

  it("sign-ins from a server file restore exactly what the logins file of the same moment restores; a safety copy first; only users links change in the schedules (PLAN test 6)", async () => {
    const svc = await import("@/lib/backup/service");
    const { buildServerBackup } = await sb();
    const { restoreServerPart } = await sr();
    const file = clone(await buildServerBackup());
    const logins = await svc.directoryPayload();
    const mutate = async () => {
      await q(`UPDATE yosched_dir.logins SET name = 'Renamed', "passwordHash" = $1 WHERE id = 'lonly'`, [HASH.other]);
      await q(`UPDATE "${W.B.schemaName}".users SET "loginId" = NULL WHERE id = 'uonly'`);
    };
    const users = async () => { const o: Record<string, unknown[]> = {}; for (const s of all()) o[s.id] = (await q(`SELECT id, "loginId" FROM "${s.schemaName}".users ORDER BY id`)).rows; return o; };
    const noUsers = (h: Record<string, Record<string, string>>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k, { ...v, users: "" }]));
    const safety = () => filesIn(path.join(root, "directory")).filter((n) => n.startsWith("pre-restore-"));
    await mutate();
    const tablesBefore = noUsers(await hashAll());
    const n0 = safety().length;
    await svc.restoreDirectory(await enc(logins), PASS, null, await actor());
    const byLogins = { logins: await loginRows(), users: await users() };
    await mutate();
    const r = await restoreServerPart({ part: "signins", bytes: await enc(file), passphrase: PASS, keyFile: null, actor: await actor() });
    expect(r.part).toBe("signins");
    expect({ logins: await loginRows(), users: await users() }).toEqual(byLogins);
    expect(noUsers(await hashAll())).toEqual(tablesBefore);
    expect(safety().length).toBe(n0 + 2);
    // The old route's restore (old tabs) takes the server file as sign-ins too.
    await mutate();
    await svc.restoreDirectory(await enc(file), PASS, null, await actor());
    expect({ logins: await loginRows(), users: await users() }).toEqual(byLogins);
    await buildServerBackup(); // PLAN test 13: the next file passes its own validator
  }, T);

  it("one company: its active-then schedules, name, admins and company-only sign-ins come back; shared ones and other companies untouched; deleted-then ones listed; the safety copy puts it back (PLAN test 7)", async () => {
    const { restoreServerPart } = await sr();
    const { buildServerBackup } = await sb();
    // Since the file: the company renamed, A and B changed, a company-only login changed, a shared login renamed.
    await q(`UPDATE yosched_dir.companies SET name = 'Changed' WHERE id = 'cx'`);
    await addGroup(W.A.schemaName, "Since A"); await addGroup(W.B.schemaName, "Since B"); await addGroup(W.C.schemaName, "Since C");
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = $1, "totpEnabled" = false, "totpSecret" = NULL WHERE id = 'lonly'`, [HASH.other]);
    await q(`UPDATE yosched_dir.logins SET name = 'Shared Renamed' WHERE id = 'lshared'`);
    await q(`UPDATE "${W.A.schemaName}".email_settings SET password = NULL`);
    const mutated = await hashAll();
    const sharedBefore = (await loginRows()).find((l) => l.id === "lshared");
    const r = await restoreServerPart({ part: "company", companyId: "cx", bytes: await enc(F), passphrase: PASS, keyFile: null, actor: await actor() });
    if (r.part !== "company") throw new Error("wrong part");
    expect(r.replaced.sort()).toEqual(["a-sched", "b-sched"]);
    expect(r.deletedThen.map((s) => s.id).sort()).toEqual([W.C.id, W.X.id].sort());
    const now = await hashAll();
    expect(now[W.A.id]).toEqual(H0[W.A.id]);
    expect(now[W.B.id]).toEqual(H0[W.B.id]);
    expect(now[W.C.id]).toEqual(mutated[W.C.id]); // deleted then: left for One schedule
    expect(now[W.FIRST.id]).toEqual(mutated[W.FIRST.id]);
    expect(now[W.E.id]).toEqual(mutated[W.E.id]);
    expect(await mailPassword(W.A.schemaName)).toBe("smtp-secret");
    expect((await q(`SELECT name FROM yosched_dir.companies WHERE id = 'cx'`)).rows[0].name).toBe("Company X");
    const lonly = (await loginRows()).find((l) => l.id === "lonly")!;
    expect(lonly).toMatchObject({ passwordHash: HASH.only, totpEnabled: true, totp: TOTP });
    expect((await loginRows()).find((l) => l.id === "lshared")).toEqual(sharedBefore);
    expect((await q(`SELECT "deletedAt" FROM yosched_dir.schedules WHERE id = $1`, [W.C.id])).rows[0].deletedAt).not.toBeNull();
    // Its company-safety copy puts the state before the restore back.
    const dir = path.join(root, "companies", "cx");
    const made = filesIn(dir);
    expect(made).toHaveLength(1);
    const { restoreCompanyBackup } = await import("@/lib/directory/company-restore");
    await restoreCompanyBackup({ companyId: "cx", actor: await actor(), passphrase: PASS, bytes: await readFile(path.join(dir, made[0])) });
    const back = await hashAll();
    expect(back[W.A.id]).toEqual(mutated[W.A.id]);
    expect(back[W.B.id]).toEqual(mutated[W.B.id]);
    expect((await q(`SELECT name FROM yosched_dir.companies WHERE id = 'cx'`)).rows[0].name).toBe("Changed");
    // One schedule then brings the deleted-then one's data back, and it stays deleted.
    await restoreServerPart({ part: "schedule", scheduleId: W.C.id, bytes: await enc(F), passphrase: PASS, keyFile: null, actor: await actor() });
    expect((await hashAll())[W.C.id]).toEqual(H0[W.C.id]);
    expect((await q(`SELECT "deletedAt" FROM yosched_dir.schedules WHERE id = $1`, [W.C.id])).rows[0].deletedAt).not.toBeNull();
    await buildServerBackup(); // PLAN test 13
  }, T);

  it("one schedule: its tables equal the file's; linked logins before or after are signed out; nothing else changes; its safety copy puts it back (PLAN tests 8, 8b)", async () => {
    const { restoreServerPart, ServerRestoreError } = await sr();
    const { buildServerBackup } = await sb();
    await addGroup(W.A.schemaName, "Later A");
    await q(`UPDATE "${W.A.schemaName}".users SET "loginId" = 'lplain' WHERE id = 'ush'`); // lplain linked before, lshared after
    const before = await hashAll();
    const svBefore = { lplain: await sv("lplain"), lshared: await sv("lshared"), lonly: await sv("lonly"), ly: await sv("ly"), ldel: await sv("ldel") };
    const dirOther = (await q(`SELECT (SELECT md5(string_agg(md5(c::text), ',' ORDER BY c.id)) FROM yosched_dir.companies c) AS c, (SELECT md5(string_agg(md5(s::text), ',' ORDER BY s.id)) FROM yosched_dir.schedules s) AS s`)).rows[0];
    const r = await restoreServerPart({ part: "schedule", scheduleId: W.A.id, bytes: await enc(F), passphrase: PASS, keyFile: null, actor: await actor() });
    if (r.part !== "schedule") throw new Error("wrong part");
    const now = await hashAll();
    expect(now[W.A.id]).toEqual(H0[W.A.id]);
    for (const id of Object.keys(before)) if (id !== W.A.id) expect(now[id]).toEqual(before[id]);
    expect(await sv("lplain")).toBeGreaterThan(svBefore.lplain);
    expect(await sv("lshared")).toBeGreaterThan(svBefore.lshared);
    expect(await sv("lonly")).toBeGreaterThan(svBefore.lonly);
    expect(await sv("ly")).toBe(svBefore.ly);
    expect(await sv("ldel")).toBe(svBefore.ldel);
    expect((await q(`SELECT (SELECT md5(string_agg(md5(c::text), ',' ORDER BY c.id)) FROM yosched_dir.companies c) AS c, (SELECT md5(string_agg(md5(s::text), ',' ORDER BY s.id)) FROM yosched_dir.schedules s) AS s`)).rows[0]).toEqual(dirOther);
    // Its own safety copy opens with the passphrase and puts the previous state back.
    const { scheduleBackupDir, restoreBackup } = await import("@/lib/backup/service");
    const { runInSchedule } = await import("@/lib/schedule-context");
    expect(r.safetyFile).toBeTruthy();
    const copy = await readFile(r.safetyFile!);
    expect(path.dirname(r.safetyFile!)).toBe(scheduleBackupDir(W.A));
    await runInSchedule(W.A, () => restoreBackup(copy, PASS, "replace"));
    expect((await hashAll())[W.A.id]).toEqual(before[W.A.id]);

    // 8b: into a schedule deleted here: data back, still deleted. Erased here: 409.
    await addGroup(W.X.schemaName, "Later X");
    await restoreServerPart({ part: "schedule", scheduleId: W.X.id, bytes: await enc(F), passphrase: PASS, keyFile: null, actor: await actor() });
    expect((await hashAll())[W.X.id]).toEqual(H0[W.X.id]);
    expect((await q(`SELECT "deletedAt" FROM yosched_dir.schedules WHERE id = $1`, [W.X.id])).rows[0].deletedAt).not.toBeNull();
    const { eraseSchedule } = await import("@/lib/directory/erase");
    await eraseSchedule(await actor(), { scheduleId: W.X.id, confirmName: "X-SCHED" });
    const e = await restoreServerPart({ part: "schedule", scheduleId: W.X.id, bytes: await enc(F), passphrase: PASS, keyFile: null, actor: await actor() }).catch((x) => x);
    expect(e).toBeInstanceOf(ServerRestoreError);
    expect(e.status).toBe(409);
    expect(e.message).toMatch(/erased/);
    await buildServerBackup(); // PLAN test 13
  }, T);

  it("refusals: another server's file for a company or a schedule; a company deleted here; not a Server Admin; an automatic file opens with its key file (PLAN test 9)", async () => {
    const { restoreServerPart, checkServerFile, ServerRestoreError } = await sr();
    const other = clone(F);
    const id = "0".repeat(24);
    (other.server as { id: string }).id = id;
    ((other.directory as { server: { id: string } }).server).id = id;
    for (const s of sections(other)) s.server.id = id;
    const before = await hashAll();
    for (const o of [{ part: "company" as const, companyId: "cx" }, { part: "schedule" as const, scheduleId: W.A.id }]) {
      const e = await restoreServerPart({ ...o, bytes: await enc(other), passphrase: PASS, keyFile: null, actor: await actor() }).catch((x) => x);
      expect(e).toBeInstanceOf(ServerRestoreError);
      expect(e.status).toBe(409);
      expect(e.message).toMatch(/another server/);
    }
    const deleted = await restoreServerPart({ part: "company", companyId: "cy", bytes: await enc(F), passphrase: PASS, keyFile: null, actor: await actor() }).catch((x) => x);
    expect(deleted.status).toBe(409);
    expect(deleted.message).toMatch(/Deleted/);
    const { NotServerAdminError } = await import("@/lib/directory/dir-write");
    await expect(restoreServerPart({ part: "schedule", scheduleId: W.A.id, bytes: await enc(F), passphrase: PASS, keyFile: null, actor: await actor("lca") })).rejects.toBeInstanceOf(NotServerAdminError);
    expect(await hashAll()).toEqual(before);
    // An automatic file: the server's key file and its passphrase open it.
    const { createBackupKey, encodeAutoBackup } = await import("@/lib/backup/format");
    const k = await createBackupKey(PASS, { N: 1024 });
    const auto = await encodeAutoBackup(F, { publicKey: k.publicKey, keyId: k.keyId, keyCreatedAt: k.createdAt });
    const sum = await checkServerFile({ bytes: auto, passphrase: PASS, keyFile: k.keyFile, actor: await actor() });
    expect(sum.kind).toBe("server");
    expect(sum.sameServer).toBe(true);
    const cx = sum.companies.find((c) => c.id === "cx")!;
    expect(cx.here).toBe("active");
    expect(cx.schedules.find((s) => s.id === W.C.id)).toMatchObject({ deletedThen: true, here: "deleted" });
    expect(cx.schedules.find((s) => s.id === W.X.id)).toMatchObject({ here: "erased" });
    expect(sum.companies.find((c) => c.id === "cy")).toMatchObject({ deletedThen: true, here: "deleted" });
  }, T);

  it("older schedule data restores one schedule and one company; newer is refused before any write; importing a package still needs the exact build (PLAN test 10)", async () => {
    const { restoreServerPart } = await sr();
    const { BackupConflictError } = await import("@/lib/backup/format");
    const older = clone(F);
    for (const s of sections(older)) for (const x of s.schedules) x.backup.migrations = x.backup.migrations.slice(0, -1);
    await addGroup(W.B.schemaName, "Later B");
    await restoreServerPart({ part: "schedule", scheduleId: W.B.id, bytes: await enc(older), passphrase: PASS, keyFile: null, actor: await actor() });
    expect((await hashAll())[W.B.id]).toEqual(H0[W.B.id]);
    await addGroup(W.B.schemaName, "Later B again");
    await restoreServerPart({ part: "company", companyId: "cx", bytes: await enc(older), passphrase: PASS, keyFile: null, actor: await actor() });
    expect((await hashAll())[W.B.id]).toEqual(H0[W.B.id]);
    const newer = clone(F);
    section(newer, "cx").schedules[0].backup.migrations.push("29990101000000_future");
    await addGroup(W.B.schemaName, "Later B once more");
    const before = await hashAll();
    for (const o of [{ part: "company" as const, companyId: "cx" }, { part: "schedule" as const, scheduleId: section(newer, "cx").schedules[0].id }]) {
      await expect(restoreServerPart({ ...o, bytes: await enc(newer), passphrase: PASS, keyFile: null, actor: await actor() })).rejects.toBeInstanceOf(BackupConflictError);
    }
    expect(await hashAll()).toEqual(before);
    const { validateCompanyPackage } = await import("@/lib/directory/company-package");
    const pkg = { ...section(older, "cx"), kind: "company-package", packageFormat: 2, appVersion: "", createdAt: "", signInDetails: true } as Record<string, unknown>;
    expect(() => validateCompanyPackage(pkg)).toThrow(/older YoSched/);
  }, T);

  it("builder vs erase, either first, and vs a company restore: all finish, no deadlock (PLAN test 12)", async () => {
    const { buildServerBackup } = await sb();
    const { restoreServerPart } = await sr();
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const del = await import("@/lib/directory/delete");
    const { eraseSchedule } = await import("@/lib/directory/erase");
    const fresh = async (slug: string) => {
      const s = await provisionSchedule({ companyId: "cx", name: slug.toUpperCase(), slug, creator: { loginId: "ladmin", name: "Server Admin" } });
      await del.deleteSchedule(await actor(), { scheduleId: s.id, confirmName: slug.toUpperCase() });
      return s.id;
    };
    // Each pause is inside one run's hook; the other run is started by the test itself, outside the hook's async
    // context (a promise made inside the hook would inherit the gates that run holds).
    const pausePoint = () => {
      let hit!: () => void, go!: () => void;
      const reached = new Promise<void>((r) => { hit = r; });
      const resume = new Promise<void>((r) => { go = r; });
      return { reached, go: () => go(), wait: async () => { hit(); await resume; } };
    };
    // The builder first: an erase starts while it holds the directory gate (between snapshots).
    const y1 = await fresh("y1-sched");
    const p1 = pausePoint();
    let fired1 = false;
    const b1 = buildServerBackup({ afterSnapshot: async (_id, attempt) => { if (attempt === 0 && !fired1) { fired1 = true; await p1.wait(); } } });
    await p1.reached;
    const erase1 = eraseSchedule(await actor(), { scheduleId: y1, confirmName: "Y1-SCHED" });
    setTimeout(p1.go, 300);
    await erase1;
    expect((await b1).kind).toBe("server-backup");
    // The erase first: the builder starts while the erase holds its gates and locks.
    const y2 = await fresh("y2-sched");
    const p2 = pausePoint();
    const erase2 = eraseSchedule(await actor(), { scheduleId: y2, confirmName: "Y2-SCHED" }, { beforeWrite: async () => { await p2.wait(); } });
    await p2.reached;
    const b2 = buildServerBackup();
    setTimeout(p2.go, 500);
    await erase2;
    expect((await b2).kind).toBe("server-backup");
    // A company restore waiting on a running build.
    const p3 = pausePoint();
    let fired3 = false;
    const b3 = buildServerBackup({ afterSnapshot: async (_id, attempt) => { if (attempt === 0 && !fired3) { fired3 = true; await p3.wait(); } } });
    await p3.reached;
    const restoring = restoreServerPart({ part: "company", companyId: "cx", bytes: await enc(F), passphrase: PASS, keyFile: null, actor: await actor() });
    setTimeout(p3.go, 300);
    expect((await b3).kind).toBe("server-backup");
    expect((await restoring).part).toBe("company");
  }, T);

  it("the disaster path on a fresh server: first run with the server file, every schedule (deleted ones too) filled from it, sign-in with password and 2FA (PLAN test 11)", async () => {
    const bytes = await enc(F);
    const srcHashes = H0;
    const svc = await import("@/lib/backup/service");
    await stopServer();
    await startSource();
    // Step 1 with the server file does it all (card #753 E2): sign-ins, every schedule made again, every one filled.
    const r = await svc.restoreFirstRun(bytes, PASS, null);
    expect(r).toMatchObject({ kind: "directory", serverFile: true });
    // Step 2 refuses a server file with its sentence.
    await expect(svc.restoreFirstRun(bytes, PASS, null, { id: W.FIRST.id, schemaName: "public" })).rejects.toThrow(/Admin › Server/);
    const { restoreServerPart } = await sr();
    for (const s of [W.FIRST, W.A, W.B, W.C, W.E]) expect(await hashSchema(s.schemaName)).toEqual(srcHashes[s.id]);
    // The old manual steps still work after it, and change nothing: the rebuild has nothing left to make, and a
    // schedule restored again from the same file comes out the same.
    const { readRebuildFile, rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    await rebuildFromLoginsBackup(await actor(), await readRebuildFile(bytes, PASS, null));
    await restoreServerPart({ part: "schedule", scheduleId: W.A.id, bytes, passphrase: PASS, keyFile: null, actor: await actor() });
    for (const s of [W.FIRST, W.A, W.B, W.C, W.E]) expect(await hashSchema(s.schemaName)).toEqual(srcHashes[s.id]);
    expect(await mailPassword(W.A.schemaName)).toBe("smtp-secret");
    const deleted = (await q(`SELECT id FROM yosched_dir.schedules WHERE "deletedAt" IS NOT NULL ORDER BY id`)).rows.map((x) => x.id);
    expect(deleted).toEqual(expect.arrayContaining([W.C.id, W.E.id]));
    const del = await import("@/lib/directory/delete");
    await del.restoreSchedule(await actor(), { scheduleId: W.C.id });
    expect(await hashSchema(W.C.schemaName)).toEqual(srcHashes[W.C.id]);
    const user = await withFrozenClock(async () => signIn("user-5@example.com", PW.only, await totpNow()));
    expect(user).toBeTruthy();
    // Card #796: each company's backup key and settings came back (the key waiting to be checked did not), and
    // so did when the server's automatic backup was chosen; the next server file holds the same.
    expect((await companyBackupRows()).keys).toEqual([{ companyId: "cx", keyId: (F.directory as { companyBackup: { keys: { keyId: string }[] } }).companyBackup.keys[0].keyId,
      keyCreatedAt: "2026-12-01T01:00:00.000Z", verifiedAt: "2026-12-02T01:00:00.000Z", pendingKeyId: null }]);
    expect((await companyBackupRows()).settings).toEqual([
      { companyId: "cx", autoEnabled: false, autoChosenAt: "2026-12-03T01:00:00.000Z", autoTime: "03:30", timeZone: "America/Chicago", keepDaily: 5, keepWeekly: 2, keepMonthly: 6 },
      { companyId: "cy", autoEnabled: true, autoChosenAt: null, autoTime: null, timeZone: null, keepDaily: 7, keepWeekly: 4, keepMonthly: 12 },
    ]);
    const next = await (await sb()).buildServerBackup(); // PLAN test 13
    const nd = next.directory as unknown as { format: number; companyBackup: unknown; server: { backup: { autoChosenAt: string | null } } };
    expect(nd.format).toBe(11); // card #613 slice 2
    expect(nd.companyBackup).toEqual((F.directory as { companyBackup: unknown }).companyBackup);
    expect(nd.server.backup.autoChosenAt).toBe("2026-11-17T02:00:00.000Z");
  }, T);

  // Review r1 CRITICAL: the disaster path must work whatever state the first schedule is in, in the file. Its
  // storage moved (as on every server after the deploy), so it can be deleted and erased like any other.
  it("the disaster path when the first schedule is EMPTY in the file, and when it is ERASED in the file: setup closes at step 1, the rebuild runs, every saved schedule comes back, the next server backup is good", async () => {
    const svc = await import("@/lib/backup/service");
    const { buildServerBackup } = await sb();
    const { restoreServerPart, ServerRestoreError } = await sr();
    const { readRebuildFile, rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { forgetScheduleList } = await import("@/lib/directory/schedules");
    const moveFirst = async () => {
      const { moveFirstSchedule, MOVED_SCHEMA } = await import("@/lib/deploy/move-first-schedule");
      const c = pg.newClient(); await c.connect();
      try { await moveFirstSchedule(c, { migrations: SCHEDULE_MIGRATIONS, backupRoot: root }); } finally { await c.end(); }
      forgetScheduleList();
      return MOVED_SCHEMA as string;
    };
    const fresh = async () => { await stopServer(); await startSource(); return moveFirst(); };

    // The source server: the first schedule (moved), and company X with schedule A that holds data.
    const firstSchema = await fresh();
    const first: Ref = { id: W.FIRST.id, schemaName: firstSchema };
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "updatedAt") VALUES
      ('ladmin', 'user-1@example.com', 'Server Admin', true, 0, $1, now()), ('lonly', 'user-5@example.com', 'Only A', false, 0, $2, now())`, [HASH.admin, HASH.only]);
    const link = async (s: Ref, uid: string, login: string, group: string) =>
      q(`INSERT INTO "${s.schemaName}".users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT $1, $2, id, $2, true, now() FROM "${s.schemaName}".groups WHERE name = $3`, [uid, login, group]);
    await addGroup(first.schemaName, "Admin"); // a fresh first schedule has no groups yet
    await link(first, "uadm", "ladmin", "Admin"); // closes first run on the source
    await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ('cx', 'co-x', 'Company X', 'active', now())`);
    const s = await provisionSchedule({ companyId: "cx", name: "A-SCHED", slug: "a-sched", creator: { loginId: "ladmin", name: "Server Admin" } });
    const A: Ref = { id: s.id, schemaName: s.schemaName };
    await link(A, "uonly", "lonly", "Staff");
    await addGroup(A.schemaName, "Team A");
    // EMPTY: the first schedule has no users, staff or assignments when the file is made.
    await q(`TRUNCATE "${first.schemaName}".users, "${first.schemaName}".staff, "${first.schemaName}".assignments CASCADE`);
    forgetScheduleList();
    const emptyFile = clone(await buildServerBackup()) as unknown as Record<string, unknown>;
    const emptyHashes = { [first.id]: await hashSchema(first.schemaName), [A.id]: await hashSchema(A.schemaName) };
    expect(sections(emptyFile).flatMap((x) => x.schedules.map((y) => y.id)).sort()).toEqual([first.id, A.id].sort());
    // ERASED: then the first schedule is deleted and erased (any company or schedule can be).
    const firstName = (await q(`SELECT name FROM yosched_dir.schedules WHERE id = $1`, [first.id])).rows[0].name as string;
    await (await import("@/lib/directory/delete")).deleteSchedule(await actor(), { scheduleId: first.id, confirmName: firstName });
    await (await import("@/lib/directory/erase")).eraseSchedule(await actor(), { scheduleId: first.id, confirmName: firstName });
    forgetScheduleList();
    const erasedFile = clone(await buildServerBackup()) as unknown as Record<string, unknown>;
    expect(sections(erasedFile).flatMap((x) => x.schedules.map((y) => y.id))).toEqual([A.id]);
    const erasedHashes = { [A.id]: await hashSchema(A.schemaName) };

    const walk = async (file: Record<string, unknown>, hashes: Record<string, Record<string, string>>) => {
      const bytes = await enc(file);
      await fresh();
      // Step 1 with the server file finishes setup: no schedule step after it, whatever the first schedule holds.
      expect(await svc.restoreFirstRun(bytes, PASS, null)).toMatchObject({ kind: "directory", serverFile: true });
      expect(await svc.inFirstRun(async () => true)).toBeNull();
      expect(await signIn("user-1@example.com", PW.admin)).toBeTruthy();
      // The rebuild runs at once (the first schedule here is still empty), then every saved schedule is filled.
      await rebuildFromLoginsBackup(await actor(), await readRebuildFile(bytes, PASS, null));
      for (const id of Object.keys(hashes)) {
        await restoreServerPart({ part: "schedule", scheduleId: id, bytes, passphrase: PASS, keyFile: null, actor: await actor() });
      }
      for (const [id, h] of Object.entries(hashes)) {
        const sn = (await q(`SELECT "schemaName" FROM yosched_dir.schedules WHERE id = $1`, [id])).rows[0].schemaName as string;
        expect(await hashSchema(sn)).toEqual(h);
      }
      expect(await signIn("user-5@example.com", PW.only)).toBeTruthy();
      await buildServerBackup(); // the next server backup is made (it checks itself against the restore's validator)
      return bytes;
    };
    await walk(emptyFile, emptyHashes);
    const bytes = await walk(erasedFile, erasedHashes);
    // The file has no data for the erased first schedule: restoring it from this file is refused plainly.
    const none = await restoreServerPart({ part: "schedule", scheduleId: first.id, bytes, passphrase: PASS, keyFile: null, actor: await actor() }).catch((x) => x);
    expect(none).toBeInstanceOf(ServerRestoreError);
    expect(none.message).toMatch(/no data for that schedule/);
  }, T);

  it("after a logins file at step 1 the schedule step stays open (the old two-file path): only a server file finishes setup at step 1", async () => {
    const svc = await import("@/lib/backup/service");
    const { encodeBackup } = await import("@/lib/backup/format");
    const loginsOnly = await encodeBackup(F.directory, PASS, { N: 1024 });
    await stopServer(); await startSource();
    expect(await svc.restoreFirstRun(loginsOnly, PASS, null)).toMatchObject({ kind: "directory" });
    expect(await svc.inFirstRun(async (t) => t?.id ?? "none")).toBe(W.FIRST.id);
    expect((await q(`SELECT "setupDoneAt" FROM yosched_dir.server_settings WHERE id = 'default'`)).rows[0].setupDoneAt).toBeNull();
  }, T);
});
