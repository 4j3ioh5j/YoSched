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

// Card #753 slice E2 (PLAN approved #5186, _scratch/plan-753-e2.md): the WHOLE server restores from one server
// file (on a running server, and at first run in one step); every rebuilt schedule fills from it; a company moves
// in from another server's file; and card #778 (a late first-run upload can't rotate the epoch after setup closed).
// On a REAL Postgres (a private embedded server; never the live one), backups in a private folder. The fixture is
// E1's (server-file-753e1.test.ts).

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "ef".repeat(32);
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
  root = mkdtempSync(path.join(tmpdir(), "yosched-e2-"));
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

const epochNow = async () => (await q(`SELECT epoch FROM yosched_dir.auth_state WHERE id = 'default'`)).rows[0]?.epoch as string | undefined;
const statusOf = async (id: string) => (await q(`SELECT status, "deletedAt" IS NOT NULL AS deleted FROM yosched_dir.schedules WHERE id = $1`, [id])).rows[0] as { status: string; deleted: boolean } | undefined;
const companyDeleted = async (id: string) => (await q(`SELECT "deletedAt" IS NOT NULL AS d FROM yosched_dir.companies WHERE id = $1`, [id])).rows[0]?.d as boolean | undefined;
const safetyNames = async () => filesIn((await sr()).serverSafetyDir());
const pick = (h: Record<string, Record<string, string>>, ids: string[]) => Object.fromEntries(ids.filter((i) => h[i]).map((i) => [i, h[i]]));
/** The file of another server: the same contents under another server id. */
function otherServer(f: Record<string, unknown>): Record<string, unknown> {
  const o = clone(f);
  const id = "0".repeat(24);
  (o.server as { id: string }).id = id;
  ((o.directory as { server: { id: string } }).server).id = id;
  for (const s of sections(o)) s.server.id = id;
  return o;
}
const fresh = async () => { await stopServer(); await startSource(); };
const addStaff = (schema: string, id: string) => q(`SET session_replication_role = replica;
  INSERT INTO "${schema}".staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('${id}', 'Staff ${id}', '${id}', 'none', now());
  SET session_replication_role = origin;`);

describe("card #753 E2: the whole server from one file", () => {
  let LR0: Record<string, unknown>[];

  it("the source server's file (E1's builder) and every schedule as it was", async () => {
    F = clone(await (await sb()).buildServerBackup()) as unknown as Record<string, unknown>;
    H0 = await hashAll();
    LR0 = await loginRows();
    expect(sections(F).map((s) => s.company.id).sort()).toEqual(["cx", "cy", W.MAIN].sort());
  }, T);

  it("Whole server on a running server: every saved schedule back, sign-ins back, things made since moved to Deleted, erased and half-made left out with a way back, a complete safety copy first (PLAN tests 2, 2b)", async () => {
    const { restoreServerPart, serverSafetyDir } = await sr();
    const del = await import("@/lib/directory/delete");
    const { provisionSchedule } = await import("@/lib/directory/provision");
    // Changes after the file was made.
    await addGroup(W.A.schemaName, "Made after the file");
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = $1 WHERE id = 'lonly'`, [HASH.other]);
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "updatedAt") VALUES ('l2', 'user-9@example.com', 'Made Later', false, 0, $1, now())`, [HASH.other]);
    await del.deleteSchedule(await actor(), { scheduleId: W.B.id, confirmName: "B-SCHED" });
    await (await import("@/lib/directory/erase")).eraseSchedule(await actor(), { scheduleId: W.B.id, confirmName: "B-SCHED" });
    await del.deleteSchedule(await actor(), { scheduleId: W.A.id, confirmName: "A-SCHED" });
    await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ('cz', 'co-z', 'Company Z', 'active', now())`);
    const z1 = await provisionSchedule({ companyId: "cz", name: "Z1", slug: "z1-sched", creator: { loginId: "ladmin", name: "Server Admin" } });
    (await import("@/lib/directory/schedules")).forgetScheduleList();
    const z1Hash = await hashSchema(z1.schemaName);
    const dHash = await hashSchema(W.D.schemaName);
    const ep = await epochNow();
    const safetyBefore = await safetyNames();

    const r = await restoreServerPart({ part: "server", bytes: await enc(F), passphrase: PASS, keyFile: null, actor: await actor() });
    expect(r.part).toBe("server");
    if (r.part !== "server") return;
    // Every saved schedule that is here (deleted ones too) equals the file.
    for (const s of [W.FIRST, W.A, W.C, W.X, W.E]) expect(await hashSchema(s.schemaName)).toEqual(H0[s.id]);
    expect(await mailPassword(W.A.schemaName)).toBe("smtp-secret");
    // Deleted states as in the file: A back in use; C, X, E and company Y deleted.
    expect(await statusOf(W.A.id)).toEqual({ status: "ready", deleted: false });
    for (const s of [W.C, W.X, W.E]) expect((await statusOf(s.id))!.deleted).toBe(true);
    expect(await companyDeleted("cy")).toBe(true);
    // Sign-ins as in the file (the later login gone, the changed password back).
    expect(await loginRows()).toEqual(LR0);
    // Left out with the way back: B erased here, D half made here (its storage untouched).
    expect(r.leftOut.find((x) => x.id === W.B.id)?.reason).toMatch(/erased/);
    expect(r.leftOut.find((x) => x.id === W.D.id)?.reason).toMatch(/being made|rebuilt|half/);
    expect(await hashSchema(W.D.schemaName)).toEqual(dHash);
    // Made after the file: moved to Deleted, data kept.
    expect(await companyDeleted("cz")).toBe(true);
    expect(await statusOf(z1.id)).toEqual({ status: "ready", deleted: true });
    expect(await hashSchema(z1.schemaName)).toEqual(z1Hash);
    expect(r.movedToDeleted.schedules).toContain(z1.id);
    // Every session ends.
    expect(await epochNow()).not.toBe(ep);
    // A complete safety copy of the state before, in the server's safety folder; it opens with the passphrase.
    const made = (await safetyNames()).filter((n) => !safetyBefore.includes(n));
    expect(made).toHaveLength(1);
    expect(r.safetyFile).toBe(made[0]);
    const { decodeBackup } = await import("@/lib/backup/format");
    const copy = (await sb()).validateServerBackup(await decodeBackup(await readFile(path.join(serverSafetyDir(), made[0])), PASS), await dirApplied());
    expect(copy.companies.find((c) => c.company.id === "cz")?.schedules.map((s) => s.id)).toEqual([z1.id]);
    expect(copy.directory.tables.logins.some((l) => (l as { id: string }).id === "l2")).toBe(true);
    // Signs in as the file says; the next server backup is good (PLAN test 9).
    expect(await withFrozenClock(async () => signIn("user-5@example.com", PW.only, await totpNow()))).toBeTruthy();
    await (await sb()).buildServerBackup();
  }, T);

  it("a failed run is put back from its safety copy, with retention at ONE copy: the source survives an interrupted put-back, schedules a failed run made go to Deleted by id, new schedules' gates are held (PLAN tests 3, 3b, 5b)", async () => {
    const { restoreServerPart } = await sr();
    const { setGateLogForTests } = await import("@/lib/write-gate");
    await q(`INSERT INTO yosched_dir.server_backup_settings (id, "keepSafety", "updatedAt") VALUES ('default', 1, now()) ON CONFLICT (id) DO UPDATE SET "keepSafety" = 1`);
    // A is absent here (so the run makes it with its id); A's storage and rows gone.
    await q(`SET session_replication_role = replica;
      DELETE FROM yosched_dir.schedule_addresses WHERE "scheduleId" = '${W.A.id}';
      DELETE FROM yosched_dir.schedules WHERE id = '${W.A.id}';
      DROP SCHEMA "${W.A.schemaName}" CASCADE;
      SET session_replication_role = origin;`);
    (await import("@/lib/directory/schedules")).forgetScheduleList();
    await addGroup(W.C.schemaName, "Before the failure");
    const Hpre = await hashAll();
    const LRpre = await loginRows();
    const bytes = await enc(F);
    const log: string[] = [];
    setGateLogForTests(log);
    let seen = 0;
    const fail = (at: number) => ({ beforeSchedule: async (id: string) => {
      if (id === W.A.id) expect(log).toContain(`${W.A.id}:exclusive`); // test 5b: a schedule the run made is held
      if (++seen === at) throw new Error("injected failure");
    } });
    const e1 = await restoreServerPart({ part: "server", bytes, passphrase: PASS, keyFile: null, actor: await actor() }, fail(2)).catch((x) => x);
    setGateLogForTests(null);
    expect(e1.message).toMatch(/injected failure/);
    expect(e1.safetyFile).toMatch(/^pre-restore-/);
    const s1 = e1.safetyFile as string;
    expect(await statusOf(W.A.id)).toMatchObject({ status: "ready" });
    // Put back, interrupted: nothing pruned, the source S1 and the recovery's own copy S2 both kept.
    seen = 0;
    const e2 = await restoreServerPart({ part: "server", safetyName: s1, bytes: Buffer.alloc(0), passphrase: PASS, keyFile: null, actor: await actor() }, fail(1)).catch((x) => x);
    expect(e2.message).toMatch(/injected failure/);
    const s2 = e2.safetyFile as string;
    expect(await safetyNames()).toEqual(expect.arrayContaining([s1, s2]));
    // Put back again from S1: done; the prune keeps the copy it made and its source.
    const r = await restoreServerPart({ part: "server", safetyName: s1, bytes: Buffer.alloc(0), passphrase: PASS, keyFile: null, actor: await actor() });
    if (r.part !== "server") throw new Error("not a server result");
    expect((await safetyNames()).sort()).toEqual([s1, r.safetyFile].sort());
    // Exactly the state before the failed run; A (made by it) moved to Deleted, its id kept.
    const now = await hashAll();
    expect(pick(now, Object.keys(Hpre))).toEqual(Hpre);
    expect(await loginRows()).toEqual(LRpre);
    expect(await statusOf(W.A.id)).toEqual({ status: "ready", deleted: true });
    await q(`UPDATE yosched_dir.server_backup_settings SET "keepSafety" = 10 WHERE id = 'default'`);
  }, T);

  it("refusals: another server's file, a logins file, a bad safety name, a wrong passphrase, not a Server Admin, a caller the file would lock out, a safety copy too big (PLAN tests 4, 2c)", async () => {
    const { restoreServerPart, ServerRestoreError } = await sr();
    const before = await hashAll();
    const files = await safetyNames();
    const base = { passphrase: PASS, keyFile: null };
    for (const part of ["server", "fill"] as const) {
      const e = await restoreServerPart({ part, bytes: await enc(otherServer(F)), ...base, actor: await actor() }).catch((x) => x);
      expect(e).toBeInstanceOf(ServerRestoreError);
      expect([e.status, e.message]).toEqual([409, expect.stringMatching(/another server/)]);
    }
    const logins = await restoreServerPart({ part: "server", bytes: await enc(F.directory), ...base, actor: await actor() }).catch((x) => x);
    expect(logins.status).toBe(400);
    for (const safetyName of ["../x", "a/b", "nope.txt", "pre-restore-2026-01-01T00-00-00-000Z.yosched-backup"]) {
      const e = await restoreServerPart({ part: "server", safetyName, bytes: Buffer.alloc(0), ...base, actor: await actor() }).catch((x) => x);
      expect(e).toBeInstanceOf(ServerRestoreError);
      expect(e.status).toBe(400);
    }
    await expect(restoreServerPart({ part: "server", bytes: await enc(F), passphrase: "a wrong passphrase here", keyFile: null, actor: await actor() })).rejects.toThrow();
    const { NotServerAdminError } = await import("@/lib/directory/dir-write");
    await expect(restoreServerPart({ part: "server", bytes: await enc(F), ...base, actor: await actor("lca") })).rejects.toBeInstanceOf(NotServerAdminError);
    // A Server Admin who is not in the file would be locked out: refused before anything is written.
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "updatedAt") VALUES ('lsa3', 'user-10@example.com', 'Later Admin', true, 0, $1, now())`, [HASH.admin]);
    const locked = await restoreServerPart({ part: "server", bytes: await enc(F), ...base, actor: await actor("lsa3") }).catch((x) => x);
    expect(locked.message).toMatch(/sign in|locked out|administrator/i);
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'lsa3'`);
    const big = await restoreServerPart({ part: "server", bytes: await enc(F), ...base, actor: await actor() }, { maxBytes: 10 }).catch((x) => x);
    expect(big.message).toMatch(/too big/);
    expect(await hashAll()).toEqual(before);
    expect(await safetyNames()).toEqual(files);
  }, T);

  it("Whole server and an erase at the same time, each started first: both finish, no deadlock (PLAN test 5)", async () => {
    const { restoreServerPart } = await sr();
    const erase = (await import("@/lib/directory/erase")).eraseSchedule;
    const bytes = await enc(F);
    const whole = restoreServerPart({ part: "server", bytes, passphrase: PASS, keyFile: null, actor: await actor() });
    const er = erase(await actor(), { scheduleId: W.X.id, confirmName: "X-SCHED" }).catch((x) => x);
    const [w, erased] = await Promise.all([whole, er]);
    expect(w.part).toBe("server");
    // Either order finishes: the erase went first (X erased, the run left it out), or the run went first and ended
    // every session, so the erase's caller is signed out (refused, nothing changed).
    const { SessionEndedError } = await import("@/lib/directory/dir-write");
    if (erased instanceof Error) {
      expect(erased).toBeInstanceOf(SessionEndedError);
      expect((await statusOf(W.X.id))!.status).toBe("ready");
    } else {
      expect((await statusOf(W.X.id))!.status).toBe("erased");
      expect(w.part === "server" && w.leftOut.some((x) => x.id === W.X.id)).toBe(true);
    }
  }, T);

  it("Fill every rebuilt schedule: a fresh server set up from a logins file, rebuilt from the server file, then filled; one with data here is skipped; again fills nothing (PLAN test 7)", async () => {
    const { restoreServerPart } = await sr();
    const svc = await import("@/lib/backup/service");
    const { encodeBackup } = await import("@/lib/backup/format");
    const bytes = await enc(F);
    await fresh();
    await svc.restoreFirstRun(await encodeBackup(F.directory, PASS, { N: 1024 }), PASS, null);
    await restoreServerPart({ part: "schedule", scheduleId: W.FIRST.id, bytes, passphrase: PASS, keyFile: null, actor: await actor() });
    const { readRebuildFile, rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    await rebuildFromLoginsBackup(await actor(), await readRebuildFile(bytes, PASS, null));
    await addStaff(W.B.schemaName, "ZZ");
    const r = await restoreServerPart({ part: "fill", bytes, passphrase: PASS, keyFile: null, actor: await actor() });
    if (r.part !== "fill") throw new Error("not a fill result");
    expect(r.filled.sort()).toEqual([W.A.id, W.C.id, W.X.id, W.E.id].sort());
    expect(r.skipped.map((x) => x.id).sort()).toEqual([W.FIRST.id, W.B.id].sort());
    expect(r.skipped.find((x) => x.id === W.B.id)!.reason).toMatch(/has data here/);
    for (const s of [W.A, W.C, W.X, W.E]) expect(await hashSchema(s.schemaName)).toEqual(H0[s.id]);
    for (const s of [W.C, W.X, W.E]) expect((await statusOf(s.id))!.deleted).toBe(true);
    const again = await restoreServerPart({ part: "fill", bytes, passphrase: PASS, keyFile: null, actor: await actor() });
    if (again.part !== "fill") throw new Error("not a fill result");
    expect(again.filled).toEqual([]);
    await q(`DELETE FROM "${W.B.schemaName}".staff WHERE id = 'ZZ'`); // its type row was never made
    await (await sb()).buildServerBackup();
  }, T);

  it("Move a company in from another server's file, and from this server's for a company erased here: new ids, people by email, no mail password, deleted-then schedules arrive in Deleted (PLAN test 8)", async () => {
    const { restoreServerPart } = await sr();
    const other = otherServer(F);
    const r = await restoreServerPart({ part: "move", companyId: "cx", name: "Company X moved", slug: "co-x-moved", withAccess: true, bytes: await enc(other), passphrase: PASS, keyFile: null, actor: await actor() });
    if (r.part !== "move") throw new Error("not a move result");
    expect(r.companyId).not.toBe("cx");
    const made = (await q(`SELECT id, "schemaName", name, "deletedAt" IS NOT NULL AS deleted FROM yosched_dir.schedules WHERE "companyId" = $1 ORDER BY name`, [r.companyId])).rows as { id: string; schemaName: string; name: string; deleted: boolean }[];
    const sec = section(other, "cx");
    expect(made.map((m) => m.name).sort()).toEqual(sec.schedules.map((s) => (s as unknown as { name: string }).name).sort());
    for (const m of made) {
      expect([W.A.id, W.B.id, W.C.id, W.X.id]).not.toContain(m.id);
      expect(m.deleted).toBe(["C-SCHED", "X-SCHED"].includes(m.name));
      expect(await mailPassword(m.schemaName)).toBeNull();
    }
    const aSchema = made.find((m) => m.name === "A-SCHED")!.schemaName;
    expect((await q(`SELECT "loginId" FROM "${aSchema}".users WHERE id = 'ush'`)).rows[0].loginId).toBe("lshared"); // by email
    // A newer migration in the file: refused before anything is made.
    const newer = clone(other);
    section(newer, "cx").schedules[0].backup.migrations.push("99999999999999_from_the_future");
    const n0 = (await q(`SELECT count(*)::int AS n FROM yosched_dir.companies`)).rows[0].n;
    await expect(restoreServerPart({ part: "move", companyId: "cx", name: "Newer", slug: "co-newer", withAccess: true, bytes: await enc(newer), passphrase: PASS, keyFile: null, actor: await actor() })).rejects.toThrow(/newer/);
    expect((await q(`SELECT count(*)::int AS n FROM yosched_dir.companies`)).rows[0].n).toBe(n0);
    // This server's file: company Y (deleted in the file) moves in as a new company; E arrives deleted.
    const y = await restoreServerPart({ part: "move", companyId: "cy", name: "Company Y again", slug: "co-y-again", withAccess: true, bytes: await enc(F), passphrase: PASS, keyFile: null, actor: await actor() });
    if (y.part !== "move") throw new Error("not a move result");
    expect((await q(`SELECT count(*)::int AS n FROM yosched_dir.schedules WHERE "companyId" = $1 AND "deletedAt" IS NOT NULL`, [y.companyId])).rows[0].n).toBe(1);
    await (await sb()).buildServerBackup();
  }, T);

  it("card #778: a first-run upload admitted while setup was open, landing after a server file closed it, is refused: no epoch change, nothing written (PLAN test 1)", async () => {
    const svc = await import("@/lib/backup/service");
    const bytes = await enc(F);
    const firstPayload = section(F, W.MAIN).schedules.find((s) => s.id === W.FIRST.id)!.backup;
    await fresh();
    const target = await svc.inFirstRun(async (t) => t); // admitted: setup is open
    expect(target?.id).toBe(W.FIRST.id);
    await svc.restoreFirstRun(bytes, PASS, null);
    const ep = await epochNow();
    const h = await hashSchema("public");
    const e = await svc.restoreFirstRun(await enc(firstPayload), PASS, null, target).catch((x) => x);
    expect(e).toBeInstanceOf(svc.FirstRunClosedError);
    expect(await epochNow()).toBe(ep);
    expect(await hashSchema("public")).toEqual(h);
  }, T);

  it("first run in ONE step from a server file: every company and schedule made with the same ids and filled; a failure part-way is finished with Whole server after sign-in (PLAN test 6)", async () => {
    const svc = await import("@/lib/backup/service");
    const { restoreServerPart } = await sr();
    const bytes = await enc(F);
    const saved = [W.FIRST, W.A, W.B, W.C, W.X, W.E];
    await fresh();
    const r = await svc.restoreFirstRun(bytes, PASS, null);
    expect(r).toMatchObject({ kind: "directory", serverFile: true });
    for (const s of saved) expect(await hashSchema(s.schemaName)).toEqual(H0[s.id]);
    for (const s of [W.C, W.X, W.E]) expect((await statusOf(s.id))!.deleted).toBe(true);
    expect(await companyDeleted("cy")).toBe(true);
    expect(await svc.inFirstRun(async () => true)).toBeNull();
    expect(await withFrozenClock(async () => signIn("user-5@example.com", PW.only, await totpNow()))).toBeTruthy();
    // Part-way: stopped after the sign-ins, finished by Whole server.
    await fresh();
    let n = 0;
    const e = await svc.restoreFirstRun(bytes, PASS, null, null, undefined, { beforeSchedule: async () => { if (++n === 2) throw new Error("injected failure"); } }).catch((x) => x);
    expect(e.message).toMatch(/Setup stopped part-way/);
    expect(await svc.inFirstRun(async () => true)).toBeNull();
    expect(await signIn("user-1@example.com", PW.admin)).toBeTruthy();
    await restoreServerPart({ part: "server", bytes, passphrase: PASS, keyFile: null, actor: await actor() });
    for (const s of saved) expect(await hashSchema(s.schemaName)).toEqual(H0[s.id]);
    await (await sb()).buildServerBackup();
  }, T);

  it("card #788: Fill whose caller is signed out while it waits for the restore fence writes nothing (the caller is checked again inside the fence)", async () => {
    const { restoreServerPart } = await sr();
    const svc = await import("@/lib/backup/service");
    const { encodeBackup } = await import("@/lib/backup/format");
    const { withRestoreFence } = await import("@/lib/write-gate");
    const { SessionEndedError } = await import("@/lib/directory/dir-write");
    const bytes = await enc(F);
    await fresh();
    await svc.restoreFirstRun(await encodeBackup(F.directory, PASS, { N: 1024 }), PASS, null);
    await restoreServerPart({ part: "schedule", scheduleId: W.FIRST.id, bytes, passphrase: PASS, keyFile: null, actor: await actor() });
    const { readRebuildFile, rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    await rebuildFromLoginsBackup(await actor(), await readRebuildFile(bytes, PASS, null));
    const empty = await hashSchema(W.A.schemaName);
    expect(empty).not.toEqual(H0[W.A.id]);
    let signedOut: Promise<void> | undefined;
    const a = await actor();
    // After Fill's first check, before its fence: another restore-fenced writer queued ahead of it signs the
    // caller out. Fill takes the fence only after that commits.
    const e = await restoreServerPart({ part: "fill", bytes, passphrase: PASS, keyFile: null, actor: a }, {
      beforeFence: async () => {
        signedOut = withRestoreFence(async () => { await q(`UPDATE yosched_dir.logins SET "sessionVersion" = "sessionVersion" + 1 WHERE id = 'ladmin'`); });
      },
    }).catch((x) => x);
    await signedOut;
    expect(signedOut).toBeDefined();
    expect(e).toBeInstanceOf(SessionEndedError);
    expect(await hashSchema(W.A.schemaName)).toEqual(empty);
    // A fresh session fills as before.
    const r = await restoreServerPart({ part: "fill", bytes, passphrase: PASS, keyFile: null, actor: await actor() });
    if (r.part !== "fill") throw new Error("not a fill result");
    expect(r.filled).toContain(W.A.id);
    expect(await hashSchema(W.A.schemaName)).toEqual(H0[W.A.id]);
  }, T);
});

// Card #613 slice 3a (PLAN round 3, review #5374): a recovery restores what its file holds, whatever moves the file
// carries. The file's logins part has a FROZEN move (company X) and a SWITCHED move (company Y). Every recovery path
// runs to the end; afterward company X refuses writes, and a schedule restore and a company restore of X are refused
// (423) with the rows unchanged.
describe("card #613 3a: recovery with moves in the file", () => {
  const MOVES = [
    { companyId: "cx", toName: "New Server", toAddress: "https://new.example.com", frozenAt: "2026-12-01T00:00:00.000Z", toCompanySlug: null, movedAt: null },
    { companyId: "cy", toName: "New Server", toAddress: "https://new.example.com", frozenAt: "2026-12-01T00:00:00.000Z", toCompanySlug: "co-y", movedAt: "2026-12-02T00:00:00.000Z" },
  ];
  const withMoves = () => {
    const f = clone(F);
    const d = f.directory as { format: number; companyMoves?: unknown };
    expect(d.format).toBe(11);
    d.companyMoves = MOVES;
    return f;
  };
  const moves = async () => (await q(`SELECT "companyId", "toCompanySlug" IS NOT NULL AS switched FROM yosched_dir.company_moves ORDER BY "companyId"`)).rows;
  async function frozenRefusals() {
    const { CompanyMovingError } = await import("@/lib/directory/moving-errors");
    const { runInScheduleId } = await import("@/lib/schedule-context");
    const { writeGate } = await import("@/lib/write-gate");
    const { prisma } = await import("@/lib/prisma");
    (await import("@/lib/directory/schedules")).forgetScheduleList();
    const before = await hashSchema(W.A.schemaName);
    const write = runInScheduleId(W.A.id, () => writeGate.shared(() => prisma.group.create({ data: { name: "After recovery", permissions: [], level: 0 } })));
    await expect(write).rejects.toBeInstanceOf(CompanyMovingError);
    const { restoreServerPart } = await sr();
    await expect(restoreServerPart({ part: "schedule", scheduleId: W.A.id, bytes: await enc(withMoves()), passphrase: PASS, keyFile: null, actor: await actor() }))
      .rejects.toBeInstanceOf(CompanyMovingError);
    const { restoreCompanyBackup } = await import("@/lib/directory/company-restore");
    await expect(restoreCompanyBackup({ companyId: "cx", actor: await actor(), passphrase: PASS, bytes: Buffer.from("not read") }))
      .rejects.toBeInstanceOf(CompanyMovingError);
    expect(await hashSchema(W.A.schemaName)).toEqual(before);
  }

  it("Whole server on a running server takes the file's moves and runs to the end", async () => {
    const { restoreServerPart } = await sr();
    const r = await restoreServerPart({ part: "server", bytes: await enc(withMoves()), passphrase: PASS, keyFile: null, actor: await actor() });
    expect(r.part).toBe("server");
    expect(await moves()).toEqual([{ companyId: "cx", switched: false }, { companyId: "cy", switched: true }]);
    await frozenRefusals();
  }, T);

  it("a first-run recovery (logins part, the first schedule, the rebuild, then Fill) runs to the end and keeps both moves", async () => {
    const { restoreServerPart } = await sr();
    const svc = await import("@/lib/backup/service");
    const { encodeBackup } = await import("@/lib/backup/format");
    const f = withMoves();
    const bytes = await enc(f);
    await fresh();
    await svc.restoreFirstRun(await encodeBackup(f.directory, PASS, { N: 1024 }), PASS, null);
    // Between the phases the rows wait for their companies (no foreign key).
    expect(await moves()).toEqual([{ companyId: "cx", switched: false }, { companyId: "cy", switched: true }]);
    await restoreServerPart({ part: "schedule", scheduleId: W.FIRST.id, bytes, passphrase: PASS, keyFile: null, actor: await actor() });
    const { readRebuildFile, rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    await rebuildFromLoginsBackup(await actor(), await readRebuildFile(bytes, PASS, null));
    const r = await restoreServerPart({ part: "fill", bytes, passphrase: PASS, keyFile: null, actor: await actor() });
    if (r.part !== "fill") throw new Error("not a fill result");
    expect(r.filled).toContain(W.A.id);
    expect(await hashSchema(W.A.schemaName)).toEqual(H0[W.A.id]);
    expect(await moves()).toEqual([{ companyId: "cx", switched: false }, { companyId: "cy", switched: true }]);
    await frozenRefusals();
  }, T);

  // Card #613 slice 3c: the recovery restores a SWITCHED company with live schedules too (its fill runs inside the
  // restore fence, never through the gate's 410), and afterward that company forwards and answers 410.
  it("card #613 3c: Whole server with a live company switched in the file fills its schedules, then the company forwards", async () => {
    const { restoreServerPart } = await sr();
    const f = withMoves();
    (f.directory as { companyMoves: unknown }).companyMoves = [{ ...MOVES[1], companyId: "cx" }];
    const r = await restoreServerPart({ part: "server", bytes: await enc(f), passphrase: PASS, keyFile: null, actor: await actor() });
    expect(r.part).toBe("server");
    expect(await moves()).toEqual([{ companyId: "cx", switched: true }]);
    expect(await hashSchema(W.A.schemaName)).toEqual(H0[W.A.id]);
    (await import("@/lib/directory/schedules")).forgetScheduleList();
    const { movedForwardTarget } = await import("@/lib/directory/addresses");
    expect(await movedForwardTarget("co-x", "a-sched", "/staff")).toBe("https://new.example.com/yosched/co-y/a-sched/staff");
    const { CompanyMovedError } = await import("@/lib/directory/moving-errors");
    const { runInScheduleId } = await import("@/lib/schedule-context");
    const { writeGate } = await import("@/lib/write-gate");
    await expect(runInScheduleId(W.A.id, () => writeGate.shared(async () => "ran"))).rejects.toBeInstanceOf(CompanyMovedError);
  }, T);
});
