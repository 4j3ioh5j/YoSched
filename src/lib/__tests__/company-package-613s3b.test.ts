import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { withFrozenClock } from "./fixtures/frozen-clock";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import { startTestPg, type TestPg } from "./pg-harness";
import { SCHEDULE_MIGRATIONS } from "@/lib/directory/schedule-migrations.generated";

// Card #613 slice 3b (plan approved in review #5376): "Move a company in" gains one choice when the file carries
// sign-ins. "Carry their sign-ins" (the default, and what a missing choice means) re-adds people with no login here
// with the password and two-step sign-in they had; "Start fresh" re-adds them with no password, two-step sign-in
// off and "must change password" set. The check before and the result after both list the people whose email
// already signs in here (matched exactly, as sign-in matches): they keep this server's password (the owner's
// decision). On a REAL Postgres (a private embedded server; never the live one).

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
const PASS = "a passphrase long enough";
const PW = { admin: "pw-admin-1", staff: "pw-staff-2", ca: "pw-ca-3", mix: "pw-mix-6" };
const STAFF_TOTP = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const HASH = { admin: hashSync(PW.admin, 4), staff: hashSync(PW.staff, 4), ca: hashSync(PW.ca, 4), mix: hashSync(PW.mix, 4) };
const MIXED = "User-6@Example.com"; // a login here whose email is not all lowercase
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const n = async (sql: string, p: unknown[] = []) => (await q(sql, p)).rows[0].n as number;
const as = (loginId: string, isServerAdmin = false) => { st.who = { loginId, isServerAdmin }; };
const footprint = async () => ({
  companies: await n(`SELECT count(*)::int n FROM yosched_dir.companies`),
  schedules: await n(`SELECT count(*)::int n FROM yosched_dir.schedules`),
  logins: await n(`SELECT count(*)::int n FROM yosched_dir.logins`),
});
type SignIn = { passwordHash: string | null; totp: { enabled: boolean; secret: string | null }; mustChangePassword: boolean };
type PLogin = { id: string; email: string | null; name: string; signIn?: SignIn };
type Pkg = { logins: PLogin[] } & Record<string, unknown>;

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  const m = (await q(`SELECT id, "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0];
  main = m.companyId;
  await q(`DELETE FROM public."_prisma_migrations"`);
  for (const mg of SCHEDULE_MIGRATIONS) await q(`INSERT INTO public."_prisma_migrations" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (gen_random_uuid()::text, $1, now(), $2, 1)`, [mg.checksum, mg.name]);
  const { encrypt } = await import("@/lib/crypto");
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "totpSecret", "totpEnabled", "mustChangePassword", "failedAttempts", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, 4, $1, NULL, false, false, 0, now()),
    ('lstaff', 'user-2@example.com', 'Staff', false, 7, $2, $3, true, false, 2, now()),
    ('lca', 'user-3@example.com', 'Company Admin', false, 0, $4, NULL, false, true, 0, now()),
    ('lsa2', 'user-4@example.com', 'Second Admin', true, 0, $1, NULL, false, false, 0, now()),
    ('lmix', $5, 'Mixed Case Here', false, 3, $6, NULL, false, false, 0, now())`,
  [HASH.admin, HASH.staff, encrypt(STAFF_TOTP), HASH.ca, MIXED, HASH.mix]);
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
}, 240_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

const lib = () => import("@/lib/directory/company-package");
async function pkgBy(actor: string, edit?: (p: Pkg) => void): Promise<Pkg> {
  const { buildCompanyPackage } = await lib();
  const p = JSON.parse(JSON.stringify(await buildCompanyPackage({ companyId: main, actorLoginId: actor }))) as Pkg;
  edit?.(p);
  return p;
}
const setEmail = (p: Pkg, id: string, email: string) => { p.logins.find((l) => l.id === id)!.email = email; };
const enc = async (p: Pkg) => (await import("@/lib/backup/format")).encodeBackup(p, PASS, { N: 1024 });
const impC = async (bytes: Buffer, o: { slug: string; withAccess?: boolean; signIns?: "carry" | "fresh" }) =>
  (await lib()).importCompanyPackage({ bytes, passphrase: PASS, name: `Company ${o.slug}`, slug: o.slug, withAccess: o.withAccess ?? true,
    ...(o.signIns ? { signIns: o.signIns } : {}), importer: { loginId: "ladmin", name: "Importer" } });
const login = async (email: string) => (await q(`SELECT * FROM yosched_dir.logins WHERE email = $1`, [email])).rows[0] as Record<string, unknown> | undefined;
const allLogins = async () => (await q(`SELECT * FROM yosched_dir.logins ORDER BY id`)).rows;
async function signIn(email: string, password: string, totpCode?: string) {
  await import("@/lib/auth");
  return st.captured!.providers[0].authorize({ email, password, totpCode }) as Promise<Record<string, unknown> | null>;
}
const totpNow = async (secret: string) => (await import("otplib")).generateSync({ secret });
const byEmail = (a: { email: string }, b: { email: string }) => (a.email < b.email ? -1 : a.email > b.email ? 1 : 0);

describe("card #613 3b: who keeps this server's password", () => {
  it("the check lists exactly the people whose email signs in here (mixed case matched exactly), and the import's keptHere is the same list", async () => {
    const bytes = await enc(await pkgBy("ladmin", (p) => {
      setEmail(p, "lstaff", MIXED); // signs in here already, as lmix
      setEmail(p, "lsa2", "user-30@example.com"); // nobody here: re-added
      p.logins.find((l) => l.id === "lca")!.signIn!.passwordHash = hashSync("the source's own password", 4);
    }));
    const checked = await (await lib()).checkCompanyPackage(bytes, PASS);
    const expected = [
      { email: MIXED, name: "Staff" },
      { email: "user-1@example.com", name: "Server Admin" },
      { email: "user-3@example.com", name: "Company Admin" },
    ];
    expect([...checked.keptHere].sort(byEmail)).toEqual(expected);
    expect(checked.matchedHere).toBe(checked.keptHere.length);

    const before = { mix: await login(MIXED), ca: await login("user-3@example.com"), admin: await login("user-1@example.com") };
    const made = await impC(bytes, { slug: "kept-co" });
    expect(made.keptHere).toEqual(checked.keptHere);
    expect(made.reAdded).toEqual([{ email: "user-30@example.com", name: "Second Admin" }]);
    // Each keeps this server's own password and sign-in, untouched (the file carried another hash for lca).
    expect(await login(MIXED)).toEqual(before.mix);
    expect(await login("user-3@example.com")).toEqual(before.ca);
    expect(await login("user-1@example.com")).toEqual(before.admin);
    expect(await signIn(MIXED, PW.mix)).toEqual(expect.objectContaining({ id: "lmix" }));
  }, 180_000);

  it("a person whose email differs only in case is not matched: not kept here", async () => {
    const bytes = await enc(await pkgBy("ladmin", (p) => setEmail(p, "lstaff", MIXED.toLowerCase())));
    const checked = await (await lib()).checkCompanyPackage(bytes, PASS);
    expect(checked.keptHere.map((k) => k.email)).not.toContain(MIXED.toLowerCase());
    expect(checked.keptHere.map((k) => k.email)).not.toContain(MIXED);
  }, 180_000);

  it("without giving access the import keeps nobody's sign-in on anyone's behalf: keptHere is empty", async () => {
    const made = await impC(await enc(await pkgBy("ladmin")), { slug: "no-access-kept", withAccess: false });
    expect(made.keptHere).toEqual([]);
  }, 180_000);
});

describe("card #613 3b: carry or start fresh", () => {
  it("\"fresh\": people with no login here are re-added with no password, two-step sign-in off, must change password, never a Server Admin", async () => {
    const bytes = await enc(await pkgBy("ladmin", (p) => { setEmail(p, "lstaff", "user-32@example.com"); setEmail(p, "lsa2", "user-33@example.com"); }));
    const before = await login("user-3@example.com");
    const made = await impC(bytes, { slug: "fresh-co", signIns: "fresh" });
    expect([...made.reAdded].sort(byEmail)).toEqual([{ email: "user-32@example.com", name: "Staff" }, { email: "user-33@example.com", name: "Second Admin" }]);
    for (const e of ["user-32@example.com", "user-33@example.com"]) {
      expect(await login(e)).toEqual(expect.objectContaining({ passwordHash: null, totpSecret: null, totpEnabled: false, mustChangePassword: true, isServerAdmin: false, failedAttempts: 0, lockedUntil: null }));
    }
    // Linked as a carried person would be, in every schedule.
    const added = (await login("user-32@example.com"))!;
    for (const s of made.schedules) expect(await n(`SELECT count(*)::int n FROM ${s.schemaName}.users WHERE "loginId" = $1 AND "isActive"`, [added.id])).toBe(1);
    // Nothing of the old sign-in works.
    expect(await withFrozenClock(async () => signIn("user-32@example.com", PW.staff, await totpNow(STAFF_TOTP)))).toBeNull();
    // A person who signs in here already is untouched either way.
    expect(await login("user-3@example.com")).toEqual(before);
    expect(made.keptHere.map((k) => k.email).sort()).toEqual(["user-1@example.com", "user-3@example.com"]);
  }, 180_000);

  it("\"carry\" (said, or left out) is today's re-add: the password and two-step sign-in from the file", async () => {
    for (const [slug, signIns, email] of [["carry-said", "carry", "user-34@example.com"], ["carry-default", undefined, "user-35@example.com"]] as const) {
      const made = await impC(await enc(await pkgBy("ladmin", (p) => setEmail(p, "lstaff", email))), { slug, signIns });
      expect(made.reAdded).toEqual([{ email, name: "Staff" }]);
      expect(await login(email)).toEqual(expect.objectContaining({ passwordHash: HASH.staff, totpEnabled: true, mustChangePassword: false, isServerAdmin: false }));
    }
  }, 180_000);

  it("a file with no sign-in details (a Company Admin's) imports as today under \"fresh\": nobody re-added", async () => {
    const made = await impC(await enc(await pkgBy("lca", (p) => setEmail(p, "lstaff", "user-36@example.com"))), { slug: "fresh-identity", signIns: "fresh" });
    expect(made.reAdded).toEqual([]);
    expect(made.notLinked).toContainEqual({ email: "user-36@example.com", name: "Staff", reason: "no login here" });
    expect(await login("user-36@example.com")).toBeUndefined();
  }, 180_000);
});

describe("card #613 3b: the routes", () => {
  const form = (bytes: Buffer, fields: Record<string, string>) => {
    const f = new FormData();
    f.set("file", new Blob([new Uint8Array(bytes)]), "x.yosched-backup");
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };
  const post = async (bytes: Buffer, fields: Record<string, string>) => {
    const { POST } = await import("@/app/api/dir/companies/import/route");
    return POST(new Request("http://localhost/api", { method: "POST", body: form(bytes, fields) }));
  };

  it("the check route lists who keeps this server's password", async () => {
    const { POST: CHECK } = await import("@/app/api/dir/companies/import/check/route");
    as("ladmin", true);
    const r = await CHECK(new Request("http://localhost/api", { method: "POST", body: form(await enc(await pkgBy("ladmin")), { passphrase: PASS }) }));
    expect(r.status).toBe(200);
    const body = await r.json();
    expect([...body.keptHere].sort(byEmail).map((k: { email: string }) => k.email)).toEqual(["user-1@example.com", "user-2@example.com", "user-3@example.com", "user-4@example.com"]);
  }, 180_000);

  it("signIns=fresh reaches the import; the reply lists keptHere beside reAdded", async () => {
    as("ladmin", true);
    const r = await post(await enc(await pkgBy("ladmin", (p) => setEmail(p, "lstaff", "user-37@example.com"))),
      { passphrase: PASS, name: "Routed Fresh", slug: "routed-fresh", withAccess: "true", signIns: "fresh" });
    expect(r.status).toBe(201);
    const body = await r.json();
    expect(body.reAdded).toEqual([{ email: "user-37@example.com", name: "Staff" }]);
    expect(body.signIns).toBe("fresh");
    expect(body.keptHere.map((k: { email: string }) => k.email).sort()).toEqual(["user-1@example.com", "user-3@example.com", "user-4@example.com"]);
    expect((await login("user-37@example.com"))!.passwordHash).toBeNull();
  }, 180_000);

  it("no signIns field (an old tab) carries the sign-ins, as today", async () => {
    as("ladmin", true);
    const r = await post(await enc(await pkgBy("ladmin", (p) => setEmail(p, "lstaff", "user-38@example.com"))),
      { passphrase: PASS, name: "Routed Old Tab", slug: "routed-old-tab", withAccess: "true" });
    expect(r.status).toBe(201);
    expect((await r.json()).signIns).toBe("carry");
    expect((await login("user-38@example.com"))!.passwordHash).toBe(HASH.staff);
  }, 180_000);

  it.each(["", "Fresh", "none"])("an unknown signIns value (%j) is 400 and makes nothing", async (v) => {
    as("ladmin", true);
    const bytes = await enc(await pkgBy("ladmin", (p) => setEmail(p, "lstaff", "user-39@example.com")));
    const before = { ...(await footprint()), logins: await allLogins() };
    const r = await post(bytes, { passphrase: PASS, name: "Bad Choice", slug: "bad-choice", withAccess: "true", signIns: v });
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/sign-in/i);
    expect({ ...(await footprint()), logins: await allLogins() }).toEqual(before);
  }, 180_000);
});
