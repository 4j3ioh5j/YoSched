import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { NextResponse } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";
import { SCHEDULE_MIGRATIONS } from "@/lib/directory/schedule-migrations.generated";

// Card #612 S5b: a company package moves a whole company (every schedule and its company administrators) to
// another server in one file, on a REAL Postgres (a private embedded server; never the live database). The
// import is all or nothing: the company and every schedule appear in ONE final transaction, or nothing is left.

const who = vi.hoisted(() => ({ loginId: "ladmin", isServerAdmin: true }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/auth-guard", () => ({
  getDirectorySession: async (opts: { serverAdmin?: boolean } = {}) => {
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
let S2: string; // the second schedule's schema
const B = "cbbbbbbbbbbbbbbbbbbbbbbbb";
const PASS = "a passphrase long enough";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { who.loginId = loginId; who.isServerAdmin = isServerAdmin; };
const n = async (sql: string, p: unknown[] = []) => (await q(sql, p)).rows[0].n as number;
/** Everything an import could leave behind. */
const footprint = async () => ({
  companies: await n(`SELECT count(*)::int n FROM yosched_dir.companies`),
  schedules: await n(`SELECT count(*)::int n FROM yosched_dir.schedules`),
  schemas: await n(`SELECT count(*)::int n FROM information_schema.schemata WHERE schema_name LIKE 's\\_%'`),
  admins: await n(`SELECT count(*)::int n FROM yosched_dir.company_admins`),
  log: await n(`SELECT count(*)::int n FROM yosched_dir.access_log`),
});
const unreadable = () => new ReadableStream({ pull() { throw new Error("the body was read"); } });
type Hooks = Record<string, (i?: number) => Promise<void>>;
type Pkg = { kind: string; packageFormat: number; company: { slug: string; name: string }; logins: { id: string; email: string | null; name: string; signIn?: unknown }[]; companyAdmins: string[];
  schedules: { slug: string; name: string; backup: { migrations: string[]; counts: Record<string, number>; tables: Record<string, Record<string, unknown>[]> } }[] };

/** A hook that stops the run until open() is called; `at` resolves when the run reaches it. */
function pause() {
  let open!: () => void; let reached!: () => void;
  const opened = new Promise<void>((r) => { open = r; });
  const at = new Promise<void>((r) => { reached = r; });
  return { hook: async () => { reached(); await opened; }, at, open: () => open() };
}
/** A snapshot reader that records which schedules were read (a spy around the real one). */
function snapSpy() {
  const calls: string[] = [];
  return { calls, snapshot: async (id: string, loginId: string) => { calls.push(id); return (await import("@/lib/directory/copy-schedule")).readSourceSnapshot(id, loginId); } };
}

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  const m = (await q(`SELECT id, "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0];
  main = m.companyId; SRC = m.id;
  await q(`DELETE FROM public."_prisma_migrations"`);
  for (const mg of SCHEDULE_MIGRATIONS) await q(`INSERT INTO public."_prisma_migrations" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (gen_random_uuid()::text, $1, now(), $2, 1)`, [mg.checksum, mg.name]);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "updatedAt") VALUES ($1, 'bee', 'Bee', now())`, [B]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "totpSecret", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, 4, 'DIR-HASH-SECRET', 'DIR-TOTP-SECRET', now()),
    ('lstaff', 'user-2@example.com', 'Staff', false, 2, NULL, NULL, now()),
    ('lca', 'user-3@example.com', 'Company Admin', false, 0, NULL, NULL, now()),
    ('lmix', 'User-5@Example.com', 'Mixed Case', false, 0, NULL, NULL, now()),
    ('lcb', 'user-8@example.com', 'Bee Admin', false, 0, NULL, NULL, now())`);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca'), ($1, 'lmix'), ($2, 'lcb')`, [main, B]);
  await q(`SET session_replication_role = replica;
    INSERT INTO public.groups (id, name, permissions, level, "updatedAt") VALUES
      ('gadm', 'Admin', ARRAY['data:backup','users:view','users:edit'], 3, now()), ('gstf', 'Staff', ARRAY['schedule:view'], 0, now());
    INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "passwordHash", "totpSecret", "updatedAt") VALUES
      ('uadm', 'Server Admin', 'gadm', 'ladmin', true, 'ROW-HASH-SECRET', 'ROW-TOTP-SECRET', now()),
      ('ustf', 'Staff', 'gstf', 'lstaff', true, NULL, NULL, now()),
      ('uca', 'Company Admin', 'gstf', 'lca', true, NULL, NULL, now()),
      ('uold', 'Never Linked', 'gstf', NULL, false, NULL, NULL, now());
    INSERT INTO public.backup_settings (id, "autoEnabled", "publicKey", "keyId", "updatedAt") VALUES ('default', true, 'PUBKEY', 'KEYID', now());
    INSERT INTO public.email_settings (id, enabled, host, username, password, "updatedAt") VALUES ('default', true, 'smtp.example.com', 'mailer', 'SMTP-SECRET-VALUE', now());
    SET session_replication_role = origin;`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  // The second schedule of the company, made the normal way (sorted after the first by its address).
  const { provisionSchedule } = await import("@/lib/directory/provision");
  const second = await provisionSchedule({ companyId: main, name: "Second", slug: "zz-second", creator: { loginId: "ladmin", name: "Server Admin" } });
  SECOND = second.id; S2 = second.schemaName;
  await q(`INSERT INTO ${S2}.users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT 'u2stf', 'Staff', id, 'lstaff', true, now() FROM ${S2}.groups WHERE name = 'Staff'`);
  await q(`INSERT INTO ${S2}.users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT 'u2mix', 'Mixed Case', id, 'lmix', true, now() FROM ${S2}.groups WHERE name = 'Staff'`);
  await q(`INSERT INTO ${S2}.email_settings (id, enabled, host, username, password, "updatedAt") VALUES ('default', true, 'smtp2.example.com', 'mailer', 'SMTP-SECRET-TWO', now())
    ON CONFLICT (id) DO UPDATE SET enabled = true, password = 'SMTP-SECRET-TWO'`);
  const first = (await q(`SELECT slug FROM yosched_dir.schedules WHERE id = $1`, [SRC])).rows[0].slug as string;
  expect(first < "zz-second").toBe(true);
}, 240_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000); // card #753: the shutdown writes out every schema this file made; over 60 s under a full suite's load

const lib = () => import("@/lib/directory/company-package");
async function companyPkg(edit?: (p: Pkg) => void, companyId = main): Promise<Pkg> {
  const { buildCompanyPackage } = await lib();
  const p = JSON.parse(JSON.stringify(await buildCompanyPackage({ companyId, actorLoginId: "ladmin" }))) as Pkg;
  edit?.(p);
  return p;
}
async function companyBytes(edit?: (p: Pkg) => void): Promise<Buffer> {
  const { encodeBackup } = await import("@/lib/backup/format");
  return encodeBackup(await companyPkg(edit), PASS, { N: 1024 });
}
const impC = async (bytes: Buffer, o: { slug: string; withAccess?: boolean; by?: string }, hooks?: Hooks) =>
  (await lib()).importCompanyPackage({ bytes, passphrase: PASS, name: `Company ${o.slug}`, slug: o.slug, withAccess: o.withAccess ?? true, importer: { loginId: o.by ?? "ladmin", name: "Importer" } }, hooks);
const exportReq = (body: unknown) => new Request("http://localhost/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const form = (fields: Record<string, string>, bytes?: Buffer) => {
  const f = new FormData();
  if (bytes) f.set("file", new Blob([new Uint8Array(bytes)]), "x.yosched-backup");
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
};

describe("card #612 S5b: exporting a company package", () => {
  it("holds every schedule (in address order), the company's administrators, and no server secret; sign-in details only as card #753 D1 allows (PLAN test 6)", async () => {
    const p = await companyPkg();
    expect(p.kind).toBe("company-package");
    expect(p.schedules.map((s) => s.slug)).toEqual([(await q(`SELECT slug FROM yosched_dir.schedules WHERE id = $1`, [SRC])).rows[0].slug, "zz-second"]);
    expect([...p.companyAdmins].sort()).toEqual(["lca", "lmix"]);
    expect(p.logins.find((l) => l.id === "lmix")?.email).toBe("User-5@Example.com"); // never lowercased
    const text = JSON.stringify(p);
    // Card #753 D1: a Server Admin's file says how each person signs in (the login's own hash; 2FA is off
    // here, so no key), and never the old per-schedule copies or the mail password.
    for (const secret of ["DIR-TOTP-SECRET", "ROW-HASH-SECRET", "ROW-TOTP-SECRET", "SMTP-SECRET-VALUE", "SMTP-SECRET-TWO"]) expect(text).not.toContain(secret);
    expect(p.logins.find((l) => l.id === "ladmin")).toEqual(expect.objectContaining({ signIn: { passwordHash: "DIR-HASH-SECRET", totp: { enabled: false, secret: null }, mustChangePassword: false } }));
    for (const l of p.logins) expect(Object.keys(l).sort()).toEqual(["email", "id", "name", "signIn"]);
    for (const s of p.schedules) expect(s.backup.tables.email_settings).toEqual([expect.objectContaining({ password: null, enabled: false })]);
    expect((await q(`SELECT password FROM ${S2}.email_settings`)).rows[0].password).toBe("SMTP-SECRET-TWO"); // the source is untouched
  }, 60_000);

  it("a company administrator who can't back up schedule 2 gets no file at all (PLAN test 2)", async () => {
    const { buildCompanyPackage } = await lib();
    // lca may back up schedule 1 and has no row in schedule 2 (triggers off: the fixture's rows have no mirrored email).
    await q(`SET session_replication_role = replica; UPDATE public.users SET "groupId" = 'gadm' WHERE id = 'uca'; SET session_replication_role = origin;`);
    try {
      const spy = snapSpy();
      await expect(buildCompanyPackage({ companyId: main, actorLoginId: "lca" }, { snapshot: spy.snapshot })).rejects.toMatchObject({ status: 403, message: expect.stringMatching(/Second/) });
      expect(spy.calls).toEqual([SRC, SECOND]);
      const { POST } = await import("@/app/api/dir/companies/export/route");
      as("lca");
      expect((await POST(exportReq({ companyId: main, passphrase: PASS }))).status).toBe(403);
    } finally {
      await q(`SET session_replication_role = replica; UPDATE public.users SET "groupId" = 'gstf' WHERE id = 'uca'; SET session_replication_role = origin;`);
      as("ladmin", true);
    }
  }, 60_000);

  it("a schedule still being made refuses the export (409) (PLAN test 4)", async () => {
    const { buildCompanyPackage } = await lib();
    const id = "cprovprovprovprovprovprov";
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, $2, 'being-made', 'Being made', $3, 'provisioning', now())`, [id, main, `s_${id}`]);
    try {
      await expect(buildCompanyPackage({ companyId: main, actorLoginId: "ladmin" })).rejects.toMatchObject({ status: 409 });
      const { POST } = await import("@/app/api/dir/companies/export/route");
      as("ladmin", true);
      expect((await POST(exportReq({ companyId: main, passphrase: PASS }))).status).toBe(409);
    } finally {
      await q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [id]);
    }
  }, 60_000);

  it("a login deleted after the snapshots leaves its rows unlinked, and the package still validates (PLAN test 5)", async () => {
    const { buildCompanyPackage, validateCompanyPackage } = await lib();
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES ('lgone5', 'user-12@example.com', 'Gone Soon', now())`);
    await q(`INSERT INTO ${S2}.users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT 'u2gone', 'Gone Soon', id, 'lgone5', true, now() FROM ${S2}.groups WHERE name = 'Staff'`);
    const p = await buildCompanyPackage({ companyId: main, actorLoginId: "ladmin" }, { afterSnapshots: async () => { await q(`DELETE FROM yosched_dir.logins WHERE id = 'lgone5'`); } });
    expect(p.logins.map((l) => l.id)).not.toContain("lgone5");
    expect(p.schedules[1].backup.tables.users.find((u) => u.id === "u2gone")).toEqual(expect.objectContaining({ loginId: null }));
    expect(() => validateCompanyPackage(JSON.parse(JSON.stringify(p)))).not.toThrow();
    await q(`DELETE FROM ${S2}.users WHERE id = 'u2gone'`);
  }, 60_000);

  it("a company too large for one file is refused before the next snapshot is kept (PLAN test 7)", async () => {
    const { buildCompanyPackage } = await lib();
    const spy = snapSpy();
    await expect(buildCompanyPackage({ companyId: main, actorLoginId: "ladmin" }, { snapshot: spy.snapshot, maxBytes: 10 }))
      .rejects.toMatchObject({ status: 422, message: expect.stringMatching(/too large for one file/) });
    expect(spy.calls).toEqual([SRC]);
  }, 60_000);

  it("more than 50 schedules is refused before any snapshot (amendment A2, test 7b)", async () => {
    const { buildCompanyPackage, MAX_COMPANY_SCHEDULES } = await lib();
    expect(MAX_COMPANY_SCHEDULES).toBe(50);
    const C = "cmanymanymanymanymanymany";
    await q(`INSERT INTO yosched_dir.companies (id, slug, name, "updatedAt") VALUES ($1, 'many', 'Many', now())`, [C]);
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt")
      SELECT 'cmany' || lpad(i::text, 20, '0'), $1, 'm-' || i, 'M ' || i, 's_cmany' || lpad(i::text, 20, '0'), 'ready', now() FROM generate_series(1, 51) i`, [C]);
    try {
      const spy = snapSpy();
      await expect(buildCompanyPackage({ companyId: C, actorLoginId: "ladmin" }, { snapshot: spy.snapshot }))
        .rejects.toMatchObject({ status: 422, message: expect.stringMatching(/more than 50 schedules/) });
      expect(spy.calls).toEqual([]);
    } finally {
      await q(`DELETE FROM yosched_dir.schedules WHERE "companyId" = $1`, [C]);
      await q(`DELETE FROM yosched_dir.companies WHERE id = $1`, [C]);
    }
  }, 60_000);

  it("a package its own import would refuse is never written (amendment A2, test 7c)", async () => {
    const { buildCompanyPackage, exportCompanyPackage } = await lib();
    const reserved = (p: { schedules: { slug: string }[] }) => { p.schedules[0].slug = "schedules"; };
    await expect(buildCompanyPackage({ companyId: main, actorLoginId: "ladmin" }, { beforeValidate: async (p) => reserved(p) }))
      .rejects.toMatchObject({ status: 500, message: expect.stringMatching(/could not be packaged/) });
    await expect(exportCompanyPackage({ companyId: main, actorLoginId: "ladmin", passphrase: PASS }, { beforeValidate: async (p) => reserved(p) }))
      .rejects.toMatchObject({ status: 500 });
  }, 60_000);

  it("the export route: 400 for a short passphrase, 403 for another company's administrator, 200 with a company file (PLAN test 3)", async () => {
    const { POST } = await import("@/app/api/dir/companies/export/route");
    as("ladmin", true);
    expect((await POST(exportReq({ companyId: main, passphrase: "short" }))).status).toBe(400);
    expect((await POST(exportReq({ companyId: "nope", passphrase: PASS }))).status).toBe(400);
    as("lcb");
    expect((await POST(exportReq({ companyId: main, passphrase: PASS }))).status).toBe(403);
    as("ladmin", true);
    const ok = await POST(exportReq({ companyId: main, passphrase: PASS }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-disposition")).toMatch(/attachment; filename="YoSched company .*\.yosched-backup"/);
    const { decodeBackup } = await import("@/lib/backup/format");
    expect(((await decodeBackup(Buffer.from(await ok.arrayBuffer()), PASS)) as Pkg).kind).toBe("company-package");
  }, 60_000);
});

describe("card #612 S5b: checking a company package (PLAN tests 8-11)", () => {
  let good: Pkg;
  beforeAll(async () => { good = await companyPkg(); }, 60_000);
  const broken = (edit: (p: Pkg) => void) => { const p = JSON.parse(JSON.stringify(good)) as Pkg; edit(p); return p; };
  const two = (p: Pkg) => p.schedules[1].backup;

  it.each([
    ["no table counts", (p: Pkg) => { delete (two(p) as Partial<Pkg["schedules"][0]["backup"]>).counts; }],
    ["a count that doesn't match its table", (p: Pkg) => { two(p).counts.users += 1; }],
    ["a table that isn't a list", (p: Pkg) => { (two(p).tables as Record<string, unknown>).staff = "nobody"; }],
    ["a count for a missing table", (p: Pkg) => { two(p).counts.not_a_table = 0; }],
    ["a users row with a password hash", (p: Pkg) => { two(p).tables.users[0].passwordHash = "x"; }],
    ["a users row naming an unlisted login", (p: Pkg) => { two(p).tables.users[0].loginId = "lnobody"; }],
  ])("damage in schedule 2: %s (422, naming the schedule)", async (_label, edit) => {
    const { validateCompanyPackage } = await lib();
    const { BackupFileError } = await import("@/lib/backup/format");
    const p = broken(edit);
    expect(() => validateCompanyPackage(p)).toThrow(BackupFileError);
    expect(() => validateCompanyPackage(p)).toThrow(/zz-second/);
  });

  it("another build's migrations in schedule 2, or a newer package format, is 409 (PLAN test 9)", async () => {
    const { validateCompanyPackage } = await lib();
    const { BackupConflictError } = await import("@/lib/backup/format");
    expect(() => validateCompanyPackage(broken((p) => { two(p).migrations.pop(); }))).toThrow(/older YoSched/);
    expect(() => validateCompanyPackage(broken((p) => { two(p).migrations.push("29990101000000_from_the_future"); }))).toThrow(/newer YoSched/);
    expect(() => validateCompanyPackage(broken((p) => { two(p).migrations.pop(); }))).toThrow(BackupConflictError);
    expect(() => validateCompanyPackage(broken((p) => { p.packageFormat = 3; }))).toThrow(BackupConflictError); // card #753 D1: 2 is this build's
  });

  it.each([
    ["two schedules at one address", (p: Pkg) => { p.schedules[1].slug = p.schedules[0].slug; }],
    ["a reserved address", (p: Pkg) => { p.schedules[1].slug = "schedules"; }],
    ["an address that isn't one", (p: Pkg) => { p.schedules[1].slug = "Not An Address"; }],
    ["more than 50 schedules", (p: Pkg) => { for (let i = 0; i < 50; i++) p.schedules.push({ ...p.schedules[1], slug: `extra-${i}` }); }],
    ["an administrator it doesn't list", (p: Pkg) => { p.companyAdmins.push("lnobody"); }],
    ["the same administrator twice", (p: Pkg) => { p.companyAdmins.push(p.companyAdmins[0]); }],
    ["a person nobody names", (p: Pkg) => { p.logins.push({ id: "lnone", email: "user-10@example.com", name: "Nobody" }); }],
    ["the same email twice", (p: Pkg) => { p.logins[1].email = p.logins[0].email; }],
    ["an extra key", (p: Pkg) => { (p as unknown as Record<string, unknown>).extra = 1; }],
    ["a login with a password hash", (p: Pkg) => { (p.logins[0] as Record<string, unknown>).passwordHash = "x"; }],
  ])("refuses %s (422) (PLAN test 10)", async (_label, edit) => {
    const { validateCompanyPackage } = await lib();
    const { BackupFileError } = await import("@/lib/backup/format");
    expect(() => validateCompanyPackage(broken(edit))).toThrow(BackupFileError);
  });

  it("a damaged file makes nothing, and Check refuses it as Import does", async () => {
    const { encodeBackup, BackupFileError } = await import("@/lib/backup/format");
    const { checkCompanyPackage } = await lib();
    const bytes = await encodeBackup(broken((p) => { two(p).counts.users += 1; }), PASS, { N: 1024 });
    const before = await footprint();
    await expect(checkCompanyPackage(bytes, PASS)).rejects.toBeInstanceOf(BackupFileError);
    await expect(impC(bytes, { slug: "damaged" })).rejects.toBeInstanceOf(BackupFileError);
    expect(await footprint()).toEqual(before);
  }, 60_000);

  it("each importer and restore names the other kind of file (PLAN test 11)", async () => {
    const { encodeBackup, BackupFileError } = await import("@/lib/backup/format");
    const { validatePayload } = await import("@/lib/backup/tables");
    const { validateDirectoryPayload } = await import("@/lib/backup/directory");
    const { importPackage, buildPackage } = await import("@/lib/directory/schedule-package");
    const companyFile = await encodeBackup(good, PASS, { N: 1024 });
    await expect(importPackage({ bytes: companyFile, passphrase: PASS, companyId: B, name: "x", slug: "cross", withAccess: true, creator: { loginId: "ladmin", name: "A" } }))
      .rejects.toThrow(/company package/);
    const scheduleFile = await encodeBackup(await buildPackage({ scheduleId: SRC, actorLoginId: "ladmin" }), PASS, { N: 1024 });
    await expect(impC(scheduleFile, { slug: "cross" })).rejects.toThrow(/schedule package/);
    await expect(impC(scheduleFile, { slug: "cross" })).rejects.toBeInstanceOf(BackupFileError);
    expect(() => validatePayload(good, [], [])).toThrow(/company package/);
    expect(() => validateDirectoryPayload(good, [])).toThrow(/company package/);
  }, 60_000);
});

describe("card #612 S5b: importing a company package", () => {
  it("round trip as a new company: every table as packaged, admins, grants, the importer an Admin (PLAN tests 1 and 1b)", async () => {
    const { decodeBackup } = await import("@/lib/backup/format");
    const { canManageCompany } = await import("@/lib/directory/company-admin");
    const bytes = await companyBytes();
    const p = await decodeBackup(bytes, PASS) as Pkg;
    const made = await impC(bytes, { slug: "moved-co" });
    expect((await q(`SELECT slug, status FROM yosched_dir.companies WHERE id = $1`, [made.companyId])).rows[0]).toEqual({ slug: "moved-co", status: "active" });
    expect(made.schedules.map((s) => s.slug)).toEqual(p.schedules.map((s) => s.slug));
    for (const [i, s] of made.schedules.entries()) {
      expect((await q(`SELECT status, "companyId" FROM yosched_dir.schedules WHERE id = $1`, [s.id])).rows[0]).toEqual({ status: "ready", companyId: made.companyId });
      for (const [t, rows] of Object.entries(p.schedules[i].backup.tables)) {
        expect({ t, n: await n(`SELECT count(*)::int n FROM ${s.schemaName}."${t}"`) }).toEqual({ t, n: rows.length });
      }
      expect((await q(`SELECT u."isActive", g.name FROM ${s.schemaName}.users u JOIN ${s.schemaName}.groups g ON g.id = u."groupId" WHERE u."loginId" = 'ladmin'`)).rows).toEqual([{ isActive: true, name: "Admin" }]);
      expect(await n(`SELECT count(*)::int n FROM ${s.schemaName}.backup_settings WHERE NOT "autoEnabled" OR "autoChosenAt" IS NOT NULL OR "publicKey" IS NOT NULL`)).toBe(0); // card #796 S5: on, nobody's choice, no key
      const linked = (await q(`SELECT "loginId" FROM ${s.schemaName}.users WHERE "loginId" IS NOT NULL AND "loginId" <> 'ladmin' ORDER BY "loginId"`)).rows.map((r) => r.loginId);
      const log = (await q(`SELECT "targetLoginId" FROM yosched_dir.access_log WHERE "scheduleId" = $1 AND action = 'grant' AND "actorLoginId" = 'ladmin' ORDER BY "targetLoginId"`, [s.id])).rows.map((r) => r.targetLoginId);
      expect(log).toEqual(linked);
      expect(linked.length).toBeGreaterThan(0);
    }
    expect((await q(`SELECT name FROM ${made.schedules[1].schemaName}.users ORDER BY id`)).rows).toEqual((await q(`SELECT name FROM ${S2}.users ORDER BY id`)).rows);
    expect((await q(`SELECT "loginId", "createdBy" FROM yosched_dir.company_admins WHERE "companyId" = $1 ORDER BY "loginId"`, [made.companyId])).rows)
      .toEqual([{ loginId: "lca", createdBy: "ladmin" }, { loginId: "lmix", createdBy: "ladmin" }]);
    expect(made.adminsNotLinked).toEqual([]);
    expect(await canManageCompany("lca", made.companyId)).toBe(true);
    expect(await canManageCompany("ladmin", made.companyId)).toBe(true);
  }, 120_000);

  it("without access: no company administrators; only the importer's own rows are linked (PLAN test 12)", async () => {
    const made = await impC(await companyBytes(), { slug: "bare-co", withAccess: false });
    expect(await n(`SELECT count(*)::int n FROM yosched_dir.company_admins WHERE "companyId" = $1`, [made.companyId])).toBe(0);
    for (const s of made.schedules) {
      expect((await q(`SELECT DISTINCT "loginId" FROM ${s.schemaName}.users WHERE "loginId" IS NOT NULL`)).rows).toEqual([{ loginId: "ladmin" }]);
      expect(await n(`SELECT count(*)::int n FROM yosched_dir.access_log WHERE "scheduleId" = $1`, [s.id])).toBe(0);
    }
    expect(made.notLinked.length).toBeGreaterThan(0);
    expect(made.notLinked.every((x) => x.reason === "not chosen")).toBe(true);
    expect(made.adminsNotLinked.map((x) => x.reason)).toEqual(["not chosen", "not chosen"]);
  }, 120_000);

  it("a company administrator who isn't a server administrator is refused before anything is made (PLAN test 13)", async () => {
    const { NotServerAdminError } = await lib();
    const bytes = await companyBytes();
    const before = await footprint();
    await expect(impC(bytes, { slug: "by-ca", by: "lca" })).rejects.toBeInstanceOf(NotServerAdminError);
    expect(await footprint()).toEqual(before);
  }, 60_000);

  it("the importer stops being a server administrator mid-run: the final flip refuses and nothing is left (PLAN test 14)", async () => {
    const { NotServerAdminError } = await lib();
    const bytes = await companyBytes();
    // A second server administrator imports (the last one who can sign in may never be demoted).
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES ('lsa2', 'user-14@example.com', 'Second Admin', true, now())`);
    const before = await footprint();
    await expect(impC(bytes, { slug: "demoted", by: "lsa2" }, { afterSchedule: async (i) => { if (i === 0) await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'lsa2'`); } }))
      .rejects.toBeInstanceOf(NotServerAdminError);
    expect(await footprint()).toEqual(before);
  }, 120_000);

  it("a company address that is taken is 409 and makes nothing (PLAN test 15)", async () => {
    const { CompanySlugTakenError } = await import("@/lib/directory/company-admin");
    const bytes = await companyBytes();
    const before = await footprint();
    await expect(impC(bytes, { slug: "bee" })).rejects.toBeInstanceOf(CompanySlugTakenError);
    expect(await footprint()).toEqual(before);
  }, 60_000);

  it("a failure while filling schedule 2 removes schedule 1 too, and the company; the lock is free (PLAN test 16)", async () => {
    const { provisioningClient, tryLockProvisioning, unlockProvisioning } = await import("@/lib/directory/provision");
    const bytes = await companyBytes();
    const before = await footprint();
    await expect(impC(bytes, { slug: "boom-fill" }, { afterReplace: async (i) => { if (i === 1) throw new Error("injected in fill"); } })).rejects.toThrow("injected in fill");
    expect(await footprint()).toEqual(before);
    const c = await provisioningClient();
    try { expect(await tryLockProvisioning(c)).toBe(true); await unlockProvisioning(c); } finally { await c.end(); }
  }, 120_000);

  it("the company row is saved but its reply is lost: the cleanup still removes it, and a retry can use the address (card #673)", async () => {
    const bytes = await companyBytes();
    const before = await footprint();
    await expect(impC(bytes, { slug: "lost-reply" }, { afterCompanyInsert: async () => { throw new Error("injected: reply lost"); } })).rejects.toThrow("injected: reply lost");
    expect((await q(`SELECT 1 FROM yosched_dir.companies WHERE slug = 'lost-reply'`)).rowCount).toBe(0);
    expect(await footprint()).toEqual(before);
    const made = await impC(bytes, { slug: "lost-reply" });
    expect(made.slug).toBe("lost-reply");
  }, 120_000);

  it("a failure inside the final flip, after schedule 1's flip steps, rolls everything back (PLAN test 17)", async () => {
    const bytes = await companyBytes();
    const before = await footprint();
    await expect(impC(bytes, { slug: "boom-flip" }, { inFlip: async (i) => { if (i === 1) throw new Error("injected in flip"); } })).rejects.toThrow("injected in flip");
    expect(await footprint()).toEqual(before);
  }, 120_000);

  it("a login deleted between the matching and the final flip: unlinked, no grant, no admin role, reported (PLAN test 18)", async () => {
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES ('ldel18', 'user-13@example.com', 'Deleted Later', now())`);
    await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'ldel18')`, [main]);
    await q(`INSERT INTO ${S2}.users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT 'u2del', 'Deleted Later', id, 'ldel18', true, now() FROM ${S2}.groups WHERE name = 'Staff'`);
    try {
      const bytes = await companyBytes();
      const made = await impC(bytes, { slug: "late-del" }, { afterMapping: async () => { await q(`DELETE FROM yosched_dir.logins WHERE id = 'ldel18'`); } });
      const s2 = made.schedules[1];
      expect((await q(`SELECT "loginId", "isActive" FROM ${s2.schemaName}.users WHERE id = 'u2del'`)).rows[0]).toEqual({ loginId: null, isActive: false });
      expect(await n(`SELECT count(*)::int n FROM yosched_dir.access_log WHERE "targetLoginId" = 'ldel18'`)).toBe(0);
      expect((await q(`SELECT "loginId" FROM yosched_dir.company_admins WHERE "companyId" = $1 ORDER BY "loginId"`, [made.companyId])).rows.map((r) => r.loginId)).toEqual(["lca", "lmix"]);
      expect(made.adminsNotLinked).toEqual([{ email: "user-13@example.com", name: "Deleted Later", reason: "no login here" }]);
    } finally {
      await q(`DELETE FROM ${S2}.users WHERE id = 'u2del'`);
      await q(`DELETE FROM yosched_dir.company_admins WHERE "loginId" = 'ldel18'`);
    }
  }, 120_000);

  it("a company package with no schedules and one administrator makes that company (PLAN test 21)", async () => {
    const { encodeBackup } = await import("@/lib/backup/format");
    const p = await companyPkg((x) => { x.schedules = []; x.logins = x.logins.filter((l) => l.id === "lca"); x.companyAdmins = ["lca"]; });
    const made = await impC(await encodeBackup(p, PASS, { N: 1024 }), { slug: "empty-co" });
    expect(made.schedules).toEqual([]);
    expect((await q(`SELECT status FROM yosched_dir.companies WHERE id = $1`, [made.companyId])).rows[0].status).toBe("active");
    expect((await q(`SELECT "loginId" FROM yosched_dir.company_admins WHERE "companyId" = $1`, [made.companyId])).rows).toEqual([{ loginId: "lca" }]);
  }, 60_000);
});

describe("card #612 S5b: nothing of an import is visible before its final transaction (PLAN tests 19, 20, 20b)", () => {
  it("while importing: not listed, not manageable, no ready address; a new schedule elsewhere waits on the lock (PLAN test 20)", async () => {
    const { managedCompanies, canManageCompany } = await import("@/lib/directory/company-admin");
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { listSchedules } = await import("@/lib/directory/schedules");
    const bytes = await companyBytes();
    const gate = pause();
    const run = impC(bytes, { slug: "paused-co" }, { beforeFinal: gate.hook });
    await gate.at;
    const c = (await q(`SELECT id, status FROM yosched_dir.companies WHERE slug = 'paused-co'`)).rows[0];
    expect(c.status).toBe("importing");
    expect((await managedCompanies("ladmin")).map((x) => x.slug)).not.toContain("paused-co");
    expect(await canManageCompany("ladmin", c.id)).toBe(false);
    expect((await listSchedules({ fresh: true })).filter((s) => s.companyId === c.id && s.status === "ready")).toEqual([]);
    const other = provisionSchedule({ companyId: B, name: "Waits", slug: "waits", creator: { loginId: "ladmin", name: "Server Admin" } });
    let waiting = false;
    for (let i = 0; i < 100 && !waiting; i++) {
      waiting = (await q(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND wait_event = 'advisory'`)).rowCount! > 0;
      if (!waiting) await new Promise((r) => setTimeout(r, 50));
    }
    expect(waiting).toBe(true);
    gate.open();
    const made = await run;
    expect((await other).id).toEqual(expect.any(String));
    expect(await canManageCompany("ladmin", made.companyId)).toBe(true);
  }, 120_000);

  it("another connection sees 'importing' until COMMIT, then 'active'; after a rollback, nothing (amendment A1, test 20b)", async () => {
    const bytes = await companyBytes();
    const gate = pause();
    const run = impC(bytes, { slug: "observed-co" }, { afterActivate: gate.hook });
    await gate.at;
    expect((await q(`SELECT status FROM yosched_dir.companies WHERE slug = 'observed-co'`)).rows).toEqual([{ status: "importing" }]);
    gate.open();
    await run;
    expect((await q(`SELECT status FROM yosched_dir.companies WHERE slug = 'observed-co'`)).rows).toEqual([{ status: "active" }]);

    const before = await footprint();
    await expect(impC(bytes, { slug: "rolled-co" }, { afterActivate: async () => { throw new Error("injected after activate"); } })).rejects.toThrow("injected after activate");
    expect((await q(`SELECT 1 FROM yosched_dir.companies WHERE slug = 'rolled-co'`)).rowCount).toBe(0);
    expect(await footprint()).toEqual(before);
  }, 180_000);

  it("process death: the startup cleanup removes the half-made company, only when no run holds the lock (PLAN test 19)", async () => {
    const { provisioningClient, lockProvisioning, unlockProvisioning, makeScheduleSchema, newScheduleId, cleanupAbandonedProvisioning } = await import("@/lib/directory/provision");
    const before = await footprint();
    const D = "cdeaddeaddeaddeaddeaddead";
    const dead = await provisioningClient();
    await lockProvisioning(dead, "5s");
    await dead.query(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ($1, 'dead-co', 'Dead', 'importing', now())`, [D]);
    await makeScheduleSchema(dead, { id: newScheduleId(), companyId: D, slug: "one", name: "One" });
    await makeScheduleSchema(dead, { id: newScheduleId(), companyId: D, slug: "two", name: "Two" });
    await dead.end(); // the process died: its lock goes with its connection

    // A company being imported that still has a schedule (another run's, ready) is never removed.
    const K = "ckeepkeepkeepkeepkeepkeep";
    await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ($1, 'keep-co', 'Keep', 'importing', now())`, [K]);
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ('ckeepsched000000000000000', $1, 'kept', 'Kept', 's_ckeepsched000000000000000', 'ready', now())`, [K]);

    const holder = await provisioningClient();
    const cleaner = await provisioningClient();
    try {
      await lockProvisioning(holder, "5s");
      expect(await cleanupAbandonedProvisioning(cleaner)).toBe(0);
      expect(await n(`SELECT count(*)::int n FROM yosched_dir.schedules WHERE "companyId" = $1`, [D])).toBe(2);
      expect(await n(`SELECT count(*)::int n FROM yosched_dir.companies WHERE id = $1`, [D])).toBe(1);
      await unlockProvisioning(holder);
      expect(await cleanupAbandonedProvisioning(cleaner)).toBe(2);
      expect(await n(`SELECT count(*)::int n FROM yosched_dir.companies WHERE id = $1`, [D])).toBe(0);
      expect(await n(`SELECT count(*)::int n FROM yosched_dir.companies WHERE id = $1`, [K])).toBe(1);
    } finally {
      await holder.end(); await cleaner.end();
      await q(`DELETE FROM yosched_dir.schedules WHERE "companyId" = $1`, [K]);
      await q(`DELETE FROM yosched_dir.companies WHERE id = $1`, [K]);
    }
    expect(await footprint()).toEqual(before);
  }, 120_000);
});

describe("card #612 S5b: the company import routes", () => {
  it("only a server administrator may import or check, refused before the body is read (403)", async () => {
    const { POST } = await import("@/app/api/dir/companies/import/route");
    const { POST: CHECK } = await import("@/app/api/dir/companies/import/check/route");
    const req = () => new Request("http://localhost/api", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, body: unreadable(), duplex: "half" } as RequestInit);
    as(""); expect((await POST(req())).status).toBe(401);
    as("lca"); expect((await POST(req())).status).toBe(403);
    as("lca"); expect((await CHECK(req())).status).toBe(403);
    as("lstaff"); expect((await POST(req())).status).toBe(403);
    as("ladmin", true);
  });

  it("check makes nothing; import is 201 with each address and who wasn't linked; a taken address is 409; a bad name is 400", async () => {
    const { POST } = await import("@/app/api/dir/companies/import/route");
    const { POST: CHECK } = await import("@/app/api/dir/companies/import/check/route");
    const bytes = await companyBytes();
    as("ladmin", true);
    const before = await footprint();
    const checked = await CHECK(new Request("http://localhost/api", { method: "POST", body: form({ passphrase: PASS }, bytes) }));
    expect(checked.status).toBe(200);
    expect(await checked.json()).toEqual(expect.objectContaining({ company: expect.objectContaining({ slug: expect.any(String) }), schedules: expect.any(Array),
      logins: expect.any(Number), matchedHere: expect.any(Number), companyAdmins: 2, companyAdminsMatchedHere: 2 }));
    expect(await footprint()).toEqual(before);
    expect((await POST(new Request("http://localhost/api", { method: "POST", body: form({ passphrase: PASS, name: "", slug: "routed-co", withAccess: "true" }, bytes) }))).status).toBe(400);
    const ok = await POST(new Request("http://localhost/api", { method: "POST", body: form({ passphrase: PASS, name: "Routed", slug: "routed-co", withAccess: "true" }, bytes) }));
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body).toEqual(expect.objectContaining({ companyId: expect.any(String), slug: "routed-co", notLinked: expect.any(Array), adminsNotLinked: [] }));
    expect(body.schedules.map((s: { address: string }) => s.address)).toContain("routed-co/zz-second");
    const again = await POST(new Request("http://localhost/api", { method: "POST", body: form({ passphrase: PASS, name: "Routed", slug: "routed-co", withAccess: "true" }, bytes) }));
    expect(again.status).toBe(409);
  }, 180_000);
});

describe("card #612 S5b: who writes company_admins (source)", () => {
  it("the import's admin insert is a function of company-admin.ts", async () => {
    const { readFileSync } = await import("node:fs");
    expect(readFileSync("src/lib/directory/company-admin.ts", "utf8")).toMatch(/export async function insertCompanyAdminsInFlip\(/);
    expect(readFileSync("src/lib/directory/company-package.ts", "utf8")).toMatch(/insertCompanyAdminsInFlip\(/);
  });

  it("card #686: a company import is refused while first-run setup is open (between the two first-run restores)", async () => {
    const bytes = await companyBytes();
    let others: string[] = [];
    // After the import filled its schedules, first-run setup opens: the first schedule is empty and the
    // server's only ready one (as between the logins restore and the first schedule's restore).
    const open = async () => {
      others = (await q(`SELECT id FROM yosched_dir.schedules WHERE status = 'ready' AND "schemaName" <> 'public'`)).rows.map((r) => r.id as string);
      await q(`UPDATE yosched_dir.schedules SET status = 'archived' WHERE id = ANY($1)`, [others]);
      await q(`SET session_replication_role = replica;
        CREATE TABLE public.x686_users AS SELECT * FROM public.users; DELETE FROM public.users;
        CREATE TABLE public.x686_staff AS SELECT * FROM public.staff; DELETE FROM public.staff;
        CREATE TABLE public.x686_asg AS SELECT * FROM public.assignments; DELETE FROM public.assignments;
        SET session_replication_role = origin;`);
    };
    try {
      const { FirstRunOpenError } = await import("@/lib/directory/provision");
      await expect(impC(bytes, { slug: "firstrun686" }, { beforeFinal: open })).rejects.toBeInstanceOf(FirstRunOpenError);
      expect(await n(`SELECT count(*)::int n FROM yosched_dir.companies WHERE slug = 'firstrun686'`)).toBe(0);
      expect(await n(`SELECT count(*)::int n FROM yosched_dir.schedules WHERE status IN ('ready', 'provisioning') AND "schemaName" <> 'public'`)).toBe(0);
    } finally {
      await q(`SET session_replication_role = replica;
        INSERT INTO public.users SELECT * FROM public.x686_users; DROP TABLE public.x686_users;
        INSERT INTO public.staff SELECT * FROM public.x686_staff; DROP TABLE public.x686_staff;
        INSERT INTO public.assignments SELECT * FROM public.x686_asg; DROP TABLE public.x686_asg;
        SET session_replication_role = origin;`);
      await q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE id = ANY($1)`, [others]);
    }
  });
});
