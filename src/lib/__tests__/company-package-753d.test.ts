import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { withFrozenClock } from "./fixtures/frozen-clock";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import { startTestPg, type TestPg } from "./pg-harness";
import { SCHEDULE_MIGRATIONS } from "@/lib/directory/schedule-migrations.generated";

// Card #753 slice D1 (PLAN #5067, approved #5068): the company package becomes complete and portable
// (format 2): the server it came from, the company's and schedules' ids, and, ONLY when a Server Admin
// exports it, how each person signs in. Import is "moving the company in": a person with no login here is
// re-added from the file (never a Server Admin), inside the import's all-or-nothing frame; a person who
// has a login here keeps it unchanged. On a REAL Postgres (a private embedded server; never the live one).

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "ab".repeat(32); // this test server's own 2FA key
  return { who: { loginId: "ladmin", isServerAdmin: true }, captured: null as null | { providers: { authorize: (c: unknown) => Promise<unknown> }[] } };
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
let main: string;
let SRC: string;
let SECOND: string;
let S2: string;
const PASS = "a passphrase long enough";
const PW = { admin: "pw-admin-1", staff: "pw-staff-2", ca: "pw-ca-3" };
const STAFF_TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const HASH = { admin: hashSync(PW.admin, 4), staff: hashSync(PW.staff, 4), ca: hashSync(PW.ca, 4) };
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const n = async (sql: string, p: unknown[] = []) => (await q(sql, p)).rows[0].n as number;
const as = (loginId: string, isServerAdmin = false) => { st.who = { loginId, isServerAdmin }; };
const footprint = async () => ({
  companies: await n(`SELECT count(*)::int n FROM yosched_dir.companies`),
  schedules: await n(`SELECT count(*)::int n FROM yosched_dir.schedules`),
  schemas: await n(`SELECT count(*)::int n FROM information_schema.schemata WHERE schema_name LIKE 's\\_%'`),
  admins: await n(`SELECT count(*)::int n FROM yosched_dir.company_admins`),
  logins: await n(`SELECT count(*)::int n FROM yosched_dir.logins`),
  log: await n(`SELECT count(*)::int n FROM yosched_dir.access_log`),
});
type SignIn = { passwordHash: string | null; totp: { enabled: boolean; secret: string | null }; mustChangePassword: boolean };
type PLogin = { id: string; email: string | null; name: string; signIn?: SignIn };
type Pkg = {
  kind: string; packageFormat: number; appVersion: string; createdAt: string;
  server?: { id: string; name: string }; signInDetails?: boolean;
  company: { id?: string; slug: string; name: string }; logins: PLogin[]; companyAdmins: string[];
  schedules: { id?: string; slug: string; name: string; backup: { migrations: string[]; counts: Record<string, number>; tables: Record<string, Record<string, unknown>[]> } }[];
};

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  const m = (await q(`SELECT id, "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0];
  main = m.companyId; SRC = m.id;
  await q(`DELETE FROM public."_prisma_migrations"`);
  for (const mg of SCHEDULE_MIGRATIONS) await q(`INSERT INTO public."_prisma_migrations" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (gen_random_uuid()::text, $1, now(), $2, 1)`, [mg.checksum, mg.name]);
  const { encrypt } = await import("@/lib/crypto");
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "totpSecret", "totpEnabled", "mustChangePassword", "failedAttempts", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, 4, $1, NULL, false, false, 0, now()),
    ('lstaff', 'user-2@example.com', 'Staff', false, 7, $2, $3, true, false, 2, now()),
    ('lca', 'user-3@example.com', 'Company Admin', false, 0, $4, NULL, false, true, 0, now()),
    ('lsa2', 'user-4@example.com', 'Second Admin', true, 0, $1, NULL, false, false, 0, now())`,
  [HASH.admin, HASH.staff, encrypt(STAFF_TOTP), HASH.ca]);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca')`, [main]);
  await q(`SET session_replication_role = replica;
    INSERT INTO public.groups (id, name, permissions, level, "updatedAt") VALUES
      ('gadm', 'Admin', ARRAY['data:backup','users:view','users:edit'], 3, now()), ('gstf', 'Staff', ARRAY['schedule:view'], 0, now());
    INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES
      ('uadm', 'Server Admin', 'gadm', 'ladmin', true, now()),
      ('ustf', 'Staff', 'gstf', 'lstaff', true, now()),
      ('uca', 'Company Admin', 'gadm', 'lca', true, now()),
      ('usa2', 'Second Admin', 'gadm', 'lsa2', true, now());
    SET session_replication_role = origin;`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  const { provisionSchedule } = await import("@/lib/directory/provision");
  const second = await provisionSchedule({ companyId: main, name: "Second", slug: "zz-second", creator: { loginId: "ladmin", name: "Server Admin" } });
  SECOND = second.id; S2 = second.schemaName;
  for (const [id, login, group] of [["u2stf", "lstaff", "Staff"], ["u2ca", "lca", "Admin"], ["u2sa2", "lsa2", "Admin"]]) {
    await q(`INSERT INTO ${S2}.users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT $1, $2, id, $2, true, now() FROM ${S2}.groups WHERE name = $3`, [id, login, group]);
  }
  await q(`UPDATE yosched_dir.server_settings SET "serverName" = 'Source Server' WHERE id = 'default'`);
}, 240_000);
// The shutdown writes out every schema this file made (about 20 schedules): 12 s alone, over 60 s under a full
// suite's load, so this hook gets its own time.
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

const lib = () => import("@/lib/directory/company-package");
const server = async () => (await q(`SELECT "serverId" AS id, "serverName" AS name FROM yosched_dir.server_settings WHERE id = 'default'`)).rows[0] as { id: string; name: string };
async function pkgBy(actor: string, edit?: (p: Pkg) => void, hooks?: Record<string, () => Promise<void>>): Promise<Pkg> {
  const { buildCompanyPackage } = await lib();
  const p = JSON.parse(JSON.stringify(await buildCompanyPackage({ companyId: main, actorLoginId: actor }, hooks))) as Pkg;
  edit?.(p);
  return p;
}
const enc = async (p: Pkg) => (await import("@/lib/backup/format")).encodeBackup(p, PASS, { N: 1024 });
const impC = async (bytes: Buffer, o: { slug: string; withAccess?: boolean; by?: string }, hooks?: Record<string, (i?: number) => Promise<void>>) =>
  (await lib()).importCompanyPackage({ bytes, passphrase: PASS, name: `Company ${o.slug}`, slug: o.slug, withAccess: o.withAccess ?? true, importer: { loginId: o.by ?? "ladmin", name: "Importer" } }, hooks);
/** The package as today's (format 1) exporter writes it: no server, no ids, no sign-in details. */
const toFormat1 = (p: Pkg): Pkg => ({
  kind: p.kind, packageFormat: 1, appVersion: p.appVersion, createdAt: p.createdAt,
  company: { slug: p.company.slug, name: p.company.name },
  logins: p.logins.map((l) => ({ id: l.id, email: l.email, name: l.name })),
  companyAdmins: p.companyAdmins,
  schedules: p.schedules.map((s) => ({ slug: s.slug, name: s.name, backup: s.backup })),
});
/** lstaff exported from the source, arriving where nobody has their email (another server). */
const moveStaff = (p: Pkg) => { p.logins.find((l) => l.id === "lstaff")!.email = "user-20@example.com"; };
const login = async (email: string) => (await q(`SELECT * FROM yosched_dir.logins WHERE email = $1`, [email])).rows[0] as Record<string, unknown> | undefined;
async function signIn(email: string, password: string, totpCode?: string) {
  await import("@/lib/auth");
  return st.captured!.providers[0].authorize({ email, password, totpCode }) as Promise<Record<string, unknown> | null>;
}
const totpNow = async (secret: string) => (await import("otplib")).generateSync({ secret });

describe("card #753 D1: exporting a company package (format 2)", () => {
  it("by a Server Admin: the source server, the company's and schedules' ids, and every person's sign-in details (PLAN test 1)", async () => {
    const p = await pkgBy("ladmin");
    expect(p.packageFormat).toBe(2);
    expect(p.signInDetails).toBe(true);
    expect(p.server).toEqual(await server());
    expect(p.company).toEqual(expect.objectContaining({ id: main }));
    expect(p.schedules.map((s) => s.id)).toEqual([SRC, SECOND]);
    const staff = p.logins.find((l) => l.id === "lstaff")!;
    expect(staff.signIn).toEqual({ passwordHash: HASH.staff, totp: { enabled: true, secret: STAFF_TOTP }, mustChangePassword: false });
    expect(p.logins.find((l) => l.id === "lca")!.signIn).toEqual({ passwordHash: HASH.ca, totp: { enabled: false, secret: null }, mustChangePassword: true });
    for (const l of p.logins) expect(Object.keys(l).sort()).toEqual(["email", "id", "name", "signIn"]);
  }, 60_000);

  it("by a Company Admin: identity only, nothing of how anyone signs in (PLAN test 2)", async () => {
    const p = await pkgBy("lca");
    expect(p.packageFormat).toBe(2);
    expect(p.signInDetails).toBe(false);
    for (const l of p.logins) expect(Object.keys(l).sort()).toEqual(["email", "id", "name"]);
    const text = JSON.stringify(p);
    for (const secret of [HASH.admin, HASH.staff, HASH.ca, STAFF_TOTP]) expect(text).not.toContain(secret);
  }, 60_000);

  it("a Server Admin demoted after the request, before the logins are read, gets the identity-only file (PLAN test 2)", async () => {
    try {
      const p = await pkgBy("lsa2", undefined, { afterSnapshots: async () => { await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'lsa2'`); } });
      expect(p.signInDetails).toBe(false);
      expect(JSON.stringify(p)).not.toContain(HASH.staff);
    } finally {
      await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = true WHERE id = 'lsa2'`);
    }
  }, 60_000);

  it("neither file holds the Server Admin flag, the session version or the lockout counters (PLAN test 2)", async () => {
    for (const p of [await pkgBy("ladmin"), await pkgBy("lca")]) {
      const people = JSON.stringify({ logins: p.logins, company: p.company, server: p.server });
      for (const k of ["isServerAdmin", "sessionVersion", "failedAttempts", "lockedUntil"]) expect(people).not.toContain(k);
    }
  }, 60_000);

  it("a 2FA key this server can't read refuses the Server Admin's export (it would lose the key)", async () => {
    const { buildCompanyPackage } = await lib();
    const good = (await q(`SELECT "totpSecret" FROM yosched_dir.logins WHERE id = 'lstaff'`)).rows[0].totpSecret as string;
    await q(`UPDATE yosched_dir.logins SET "totpSecret" = 'not:readable:here' WHERE id = 'lstaff'`);
    try {
      await expect(buildCompanyPackage({ companyId: main, actorLoginId: "ladmin" })).rejects.toMatchObject({ status: 500, message: expect.stringMatching(/two-factor key/) });
    } finally {
      await q(`UPDATE yosched_dir.logins SET "totpSecret" = $1 WHERE id = 'lstaff'`, [good]);
    }
  }, 60_000);

  it("the export route gives a Server Admin's file with sign-in details", async () => {
    const { POST } = await import("@/app/api/dir/companies/export/route");
    const { decodeBackup } = await import("@/lib/backup/format");
    as("ladmin", true);
    const ok = await POST(new Request("http://localhost/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ companyId: main, passphrase: PASS }) }));
    expect(ok.status).toBe(200);
    const p = (await decodeBackup(Buffer.from(await ok.arrayBuffer()), PASS)) as Pkg;
    expect([p.packageFormat, p.signInDetails]).toEqual([2, true]);
  }, 60_000);
});

describe("card #753 D1: checking a format-2 file", () => {
  let good: Pkg;
  beforeAll(async () => { good = await pkgBy("ladmin"); }, 60_000);
  const broken = (edit: (p: Pkg) => void) => { const p = JSON.parse(JSON.stringify(good)) as Pkg; edit(p); return p; };
  const staff = (p: Pkg) => p.logins.find((l) => l.id === "lstaff")!;

  it.each([
    ["no server", (p: Pkg) => { delete p.server; }],
    ["a damaged server id", (p: Pkg) => { p.server!.id = "Not An Id"; }],
    ["no company id", (p: Pkg) => { delete p.company.id; }],
    ["a schedule without its id", (p: Pkg) => { delete p.schedules[1].id; }],
    ["two schedules with one id", (p: Pkg) => { p.schedules[1].id = p.schedules[0].id; }],
    ["sign-in details in a file that says it has none", (p: Pkg) => { p.signInDetails = false; }],
    ["a person missing their sign-in details", (p: Pkg) => { delete staff(p).signIn; }],
    ["2FA on with no key", (p: Pkg) => { staff(p).signIn!.totp.secret = null; }],
    ["a 2FA key that isn't one", (p: Pkg) => { staff(p).signIn!.totp.secret = "not base32!"; }],
    ["a key with 2FA off", (p: Pkg) => { const s = staff(p).signIn!; s.totp.enabled = false; }],
    ["an extra key in sign-in details", (p: Pkg) => { (staff(p).signIn as Record<string, unknown>).isServerAdmin = true; }],
    ["the Server Admin flag on a person", (p: Pkg) => { (staff(p) as Record<string, unknown>).isServerAdmin = true; }],
    ["a password hash that isn't text", (p: Pkg) => { (staff(p).signIn as Record<string, unknown>).passwordHash = 5; }],
  ])("refuses %s (422)", async (_label, edit) => {
    const { validateCompanyPackage } = await lib();
    const { BackupFileError } = await import("@/lib/backup/format");
    expect(() => validateCompanyPackage(broken(edit))).toThrow(BackupFileError);
  });

  it("a newer package format is 409; format 1 and the identity-only format 2 pass", async () => {
    const { validateCompanyPackage } = await lib();
    const { BackupConflictError } = await import("@/lib/backup/format");
    expect(() => validateCompanyPackage(broken((p) => { p.packageFormat = 3; }))).toThrow(BackupConflictError);
    expect(() => validateCompanyPackage(toFormat1(good))).not.toThrow();
    expect(() => validateCompanyPackage(JSON.parse(JSON.stringify(good)))).not.toThrow();
    const identity = await pkgBy("lca");
    expect(() => validateCompanyPackage(identity)).not.toThrow();
  }, 60_000);

  it("the check names the source server; a file of a company that is still here says so (PLAN test 6)", async () => {
    const { checkCompanyPackage } = await lib();
    const here = await checkCompanyPackage(await enc(good), PASS);
    expect(here).toEqual(expect.objectContaining({ packageFormat: 2, server: await server(), sameServer: true, signInDetails: true,
      companyHere: { slug: good.company.slug, name: good.company.name } }));
    const away = await checkCompanyPackage(await enc(broken((p) => { p.server = { id: "x".repeat(24), name: "Old Server" }; moveStaff(p); })), PASS);
    expect(away).toEqual(expect.objectContaining({ server: { id: "x".repeat(24), name: "Old Server" }, sameServer: false, companyHere: null, reAddable: 1 }));
    const old = await checkCompanyPackage(await enc(toFormat1(good)), PASS);
    expect(old).toEqual(expect.objectContaining({ packageFormat: 1, server: null, sameServer: false, signInDetails: false, companyHere: null, reAddable: 0 }));
  }, 60_000);
});

describe("card #753 D1: moving a company in", () => {
  it("a person with no login here is re-added from the file and signs in with their password and 2FA; one who has a login keeps it (PLAN test 4)", async () => {
    const { decrypt } = await import("@/lib/crypto");
    const p = await pkgBy("ladmin", (x) => {
      moveStaff(x);
      x.logins.find((l) => l.id === "lca")!.signIn!.passwordHash = hashSync("another password", 4); // the source's own, older password
    });
    const caBefore = await login("user-3@example.com");
    const made = await impC(await enc(p), { slug: "moved-in" });
    expect(made.reAdded).toEqual([{ email: "user-20@example.com", name: "Staff" }]);
    const added = (await login("user-20@example.com"))!;
    expect(added).toEqual(expect.objectContaining({ name: "Staff", passwordHash: HASH.staff, totpEnabled: true, mustChangePassword: false, isServerAdmin: false, failedAttempts: 0, lockedUntil: null }));
    expect(added.id).not.toBe("lstaff");
    expect(added.totpSecret).not.toBe(STAFF_TOTP); // protected with this server's key
    expect(decrypt(added.totpSecret as string)).toBe(STAFF_TOTP);
    for (const s of made.schedules) {
      expect(await n(`SELECT count(*)::int n FROM ${s.schemaName}.users WHERE "loginId" = $1 AND "isActive"`, [added.id])).toBe(1);
    }
    expect(await login("user-3@example.com")).toEqual(caBefore); // left exactly as it was
    expect(await signIn("user-20@example.com", PW.staff)).toBeNull(); // 2FA is on: no code, no entry
    const user = await withFrozenClock(async () => signIn("user-20@example.com", PW.staff, await totpNow(STAFF_TOTP)));
    expect(user).toEqual(expect.objectContaining({ id: added.id, secondFactor: "totp" }));
  }, 180_000);

  it("a re-added person is never a Server Admin, even one who was on the source", async () => {
    const p = await pkgBy("ladmin", (x) => { x.logins.find((l) => l.id === "lsa2")!.email = "user-21@example.com"; });
    const made = await impC(await enc(p), { slug: "no-admin-co" });
    expect(made.reAdded.map((r) => r.email)).toContain("user-21@example.com");
    expect((await login("user-21@example.com"))!.isServerAdmin).toBe(false);
  }, 180_000);

  it("without giving access, nobody is created (PLAN test 4)", async () => {
    const before = await footprint();
    const made = await impC(await enc(await pkgBy("ladmin", (x) => { x.logins.find((l) => l.id === "lstaff")!.email = "user-22@example.com"; })), { slug: "no-access-co", withAccess: false });
    expect(made.reAdded).toEqual([]);
    expect(await login("user-22@example.com")).toBeUndefined();
    expect((await footprint()).logins).toBe(before.logins);
  }, 180_000);

  it("a Company Admin's file (no sign-in details) re-adds nobody: the person is reported as having no login here", async () => {
    const made = await impC(await enc(await pkgBy("lca", (x) => { x.logins.find((l) => l.id === "lstaff")!.email = "user-23@example.com"; })), { slug: "identity-co" });
    expect(made.reAdded).toEqual([]);
    expect(made.notLinked).toContainEqual({ email: "user-23@example.com", name: "Staff", reason: "no login here" });
    expect(await login("user-23@example.com")).toBeUndefined();
  }, 180_000);

  it("a format-1 file still imports exactly as before: no one re-added (PLAN test 3)", async () => {
    const p = toFormat1(await pkgBy("ladmin", (x) => { x.logins.find((l) => l.id === "lstaff")!.email = "user-24@example.com"; }));
    const made = await impC(await enc(p), { slug: "format-one-co" });
    expect(made.reAdded).toEqual([]);
    expect(made.notLinked).toContainEqual({ email: "user-24@example.com", name: "Staff", reason: "no login here" });
    expect((await q(`SELECT status FROM yosched_dir.companies WHERE id = $1`, [made.companyId])).rows[0].status).toBe("active");
  }, 180_000);

  it.each([
    ["while filling schedule 2", { afterReplace: async (i?: number) => { if (i === 1) throw new Error("injected"); } }],
    ["inside the final transaction, after schedule 1's flip", { inFlip: async (i?: number) => { if (i === 1) throw new Error("injected"); } }],
  ])("a failure %s leaves nobody re-added and every login that was here untouched (PLAN test 5)", async (_label, hooks) => {
    const bytes = await enc(await pkgBy("ladmin", (x) => { x.logins.find((l) => l.id === "lstaff")!.email = "user-25@example.com"; }));
    const before = await footprint();
    const logins = (await q(`SELECT * FROM yosched_dir.logins ORDER BY id`)).rows;
    await expect(impC(bytes, { slug: "boom-co" }, hooks)).rejects.toThrow("injected");
    expect(await footprint()).toEqual(before);
    expect((await q(`SELECT * FROM yosched_dir.logins ORDER BY id`)).rows).toEqual(logins);
  }, 180_000);

  it("the final COMMIT succeeds but its reply is lost: the cleanup keeps the company AND its re-added people (Codex D1 follow-up)", async () => {
    const bytes = await enc(await pkgBy("ladmin", (x) => { x.logins.find((l) => l.id === "lstaff")!.email = "user-26@example.com"; }));
    await expect(impC(bytes, { slug: "lost-commit-co" }, { afterCommit: async () => { throw new Error("injected: reply lost"); } })).rejects.toThrow("injected: reply lost");
    const c = (await q(`SELECT id, status FROM yosched_dir.companies WHERE slug = 'lost-commit-co'`)).rows[0];
    expect(c.status).toBe("active");
    const added = (await login("user-26@example.com"))!;
    expect(added).toBeDefined();
    const schemas = (await q(`SELECT "schemaName", status FROM yosched_dir.schedules WHERE "companyId" = $1`, [c.id])).rows;
    expect(schemas.map((s) => s.status)).toEqual(["ready", "ready"]);
    for (const s of schemas) expect(await n(`SELECT count(*)::int n FROM ${s.schemaName}.users WHERE "loginId" = $1`, [added.id])).toBe(1);
  }, 180_000);

  it("someone with the same email is added here during the import: refused plainly, nothing left (409)", async () => {
    const { ImportLoginTakenError } = await lib();
    const bytes = await enc(await pkgBy("ladmin", (x) => { x.logins.find((l) => l.id === "lstaff")!.email = "user-27@example.com"; }));
    const before = await footprint();
    await expect(impC(bytes, { slug: "race-co" }, { beforeFinal: async () => {
      await q(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES ('lrace', 'user-27@example.com', 'Raced', now())`);
    } })).rejects.toBeInstanceOf(ImportLoginTakenError);
    expect(await footprint()).toEqual({ ...before, logins: before.logins + 1 });
    expect((await login("user-27@example.com"))!.id).toBe("lrace");
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'lrace'`);
  }, 180_000);

  it("the next export of a moved-in company passes the check (PLAN test 7)", async () => {
    const { buildCompanyPackage, validateCompanyPackage } = await lib();
    const made = await impC(await enc(await pkgBy("ladmin", (x) => { x.logins.find((l) => l.id === "lstaff")!.email = "user-28@example.com"; })), { slug: "round-co" });
    const again = await buildCompanyPackage({ companyId: made.companyId, actorLoginId: "ladmin" });
    expect(again.packageFormat).toBe(2);
    expect(() => validateCompanyPackage(JSON.parse(JSON.stringify(again)))).not.toThrow();
    expect(again.logins.find((l) => l.email === "user-28@example.com")?.signIn?.totp.secret).toBe(STAFF_TOTP);
  }, 180_000);

  it("the import route lists who was re-added; the check route names the source server", async () => {
    const { POST } = await import("@/app/api/dir/companies/import/route");
    const { POST: CHECK } = await import("@/app/api/dir/companies/import/check/route");
    const bytes = await enc(await pkgBy("ladmin", (x) => { x.logins.find((l) => l.id === "lstaff")!.email = "user-29@example.com"; }));
    const form = (fields: Record<string, string>) => {
      const f = new FormData();
      f.set("file", new Blob([new Uint8Array(bytes)]), "x.yosched-backup");
      for (const [k, v] of Object.entries(fields)) f.set(k, v);
      return f;
    };
    as("ladmin", true);
    const checked = await (await CHECK(new Request("http://localhost/api", { method: "POST", body: form({ passphrase: PASS }) }))).json();
    expect(checked).toEqual(expect.objectContaining({ server: await server(), sameServer: true, reAddable: 1 }));
    const ok = await POST(new Request("http://localhost/api", { method: "POST", body: form({ passphrase: PASS, name: "Routed", slug: "routed-in", withAccess: "true" }) }));
    expect(ok.status).toBe(201);
    expect((await ok.json()).reAdded).toEqual([{ email: "user-29@example.com", name: "Staff" }]);
  }, 180_000);
});
