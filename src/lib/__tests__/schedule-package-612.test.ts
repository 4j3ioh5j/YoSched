import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { NextResponse } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";
import { SCHEDULE_MIGRATIONS } from "@/lib/directory/schedule-migrations.generated";

// Card #612 S5a: a schedule package moves one schedule to another server (export here, import there),
// on a REAL Postgres (a private embedded server; never the live database). Sign-in details never travel:
// the package lists the people's email and name only, and an import links a person only to a login of
// the importing server whose email is EXACTLY the same (as sign-in matches it).

const who = vi.hoisted(() => ({ loginId: "ladmin", isServerAdmin: true }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/auth-guard", () => ({
  getDirectorySession: async () => {
    if (!who.loginId) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }), session: null };
    const { getDirEpoch } = await import("@/lib/directory/logins");
    const sv = (await pg.admin.query(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [who.loginId])).rows[0].sessionVersion as number;
    return { error: null, session: { user: { id: who.loginId } }, loginId: who.loginId, isServerAdmin: who.isServerAdmin,
      actor: { loginId: who.loginId, sv, ep: await getDirEpoch() } };
  },
}));

let pg: TestPg;
let main: string;
let SRC: string;
const B = "cbbbbbbbbbbbbbbbbbbbbbbbb";
const PASS = "a passphrase long enough";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { who.loginId = loginId; who.isServerAdmin = isServerAdmin; };
const scheduleCount = async () => (await q(`SELECT count(*)::int n FROM yosched_dir.schedules`)).rows[0].n as number;
const schemaCount = async () => (await q(`SELECT count(*)::int n FROM information_schema.schemata WHERE schema_name LIKE 's\\_%'`)).rows[0].n as number;
const versions = async () => (await q(`SELECT id, "sessionVersion" FROM yosched_dir.logins ORDER BY id`)).rows;
const creator = (loginId: string, name = "Importer") => ({ loginId, name });
/** A request body that fails the test if anything reads it. */
const unreadable = () => new ReadableStream({ pull() { throw new Error("the body was read"); } });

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
    ('lgone', 'user-6@example.com', 'Gone Soon', false, 0, NULL, NULL, now()),
    ('ldel', 'user-7@example.com', 'Deleted Later', false, 0, NULL, NULL, now()),
    ('lcb', 'user-8@example.com', 'Bee Admin', false, 0, NULL, NULL, now()),
    ('lcase', 'user-9@example.com', 'Lower Case', false, 0, NULL, NULL, now())`);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca'), ($2, 'lcb')`, [main, B]);
  await q(`SET session_replication_role = replica;
    INSERT INTO public.groups (id, name, permissions, level, "updatedAt") VALUES
      ('gadm', 'Admin', ARRAY['data:backup','users:view','users:edit'], 3, now()), ('gstf', 'Staff', ARRAY['schedule:view'], 0, now());
    INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "passwordHash", "totpSecret", "updatedAt") VALUES
      ('uadm', 'Server Admin', 'gadm', 'ladmin', true, 'ROW-HASH-SECRET', 'ROW-TOTP-SECRET', now()),
      ('ustf', 'Staff', 'gstf', 'lstaff', true, NULL, NULL, now()),
      ('uca', 'Company Admin', 'gstf', 'lca', true, NULL, NULL, now()),
      ('umix', 'Mixed Case', 'gstf', 'lmix', false, NULL, NULL, now()),
      ('ugone', 'Gone Soon', 'gstf', 'lgone', true, NULL, NULL, now()),
      ('udel', 'Deleted Later', 'gstf', 'ldel', true, NULL, NULL, now()),
      ('uold', 'Never Linked', 'gstf', NULL, false, NULL, NULL, now());
    INSERT INTO public.backup_settings (id, "autoEnabled", "publicKey", "keyId", "updatedAt") VALUES ('default', true, 'PUBKEY', 'KEYID', now());
    INSERT INTO public.email_settings (id, enabled, host, username, password, "updatedAt") VALUES ('default', true, 'smtp.example.com', 'mailer', 'SMTP-SECRET-VALUE', now());
    SET session_replication_role = origin;`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);

const lib = () => import("@/lib/directory/schedule-package");
async function packageBytes(edit?: (p: Record<string, unknown>) => void): Promise<Buffer> {
  const { buildPackage } = await lib();
  const { encodeBackup } = await import("@/lib/backup/format");
  const p = await buildPackage({ scheduleId: SRC, actorLoginId: "ladmin" }) as unknown as Record<string, unknown>;
  edit?.(p);
  return encodeBackup(p, PASS, { N: 1024 });
}
const imp = async (bytes: Buffer, o: { slug: string; withAccess?: boolean; companyId?: string; by?: string }, hooks?: Record<string, () => Promise<void>>) =>
  (await lib()).importPackage({ bytes, passphrase: PASS, companyId: o.companyId ?? B, name: o.slug, slug: o.slug, withAccess: o.withAccess ?? true, creator: creator(o.by ?? "ladmin") }, hooks);

describe("card #612 S5a: exporting a schedule package", () => {
  it("only someone who manages the company AND can back up the schedule may export (PLAN test 1)", async () => {
    const { POST } = await import("@/app/api/dir/schedules/export/route");
    const req = () => new Request("http://localhost/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scheduleId: SRC, passphrase: PASS }) });
    as("lcb"); expect((await POST(req())).status).toBe(403); // another company's administrator
    as("lca"); expect((await POST(req())).status).toBe(403); // this company's administrator, but no data:backup in the schedule
    as("ladmin", true);
    const ok = await POST(req());
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-disposition")).toMatch(/attachment; filename=".*\.yosched-backup"/);
    const { decodeBackup } = await import("@/lib/backup/format");
    const p = await decodeBackup(Buffer.from(await ok.arrayBuffer()), PASS) as Record<string, unknown>;
    expect(p.kind).toBe("schedule-package");
    expect(p.source).toEqual({ companySlug: expect.any(String), companyName: expect.any(String), scheduleSlug: expect.any(String), scheduleName: expect.any(String) });
  }, 60_000);

  it("holds no sign-in detail or server secret (PLAN test 2, amendment 4)", async () => {
    const { buildPackage } = await lib();
    const p = await buildPackage({ scheduleId: SRC, actorLoginId: "ladmin" });
    const text = JSON.stringify(p);
    for (const secret of ["DIR-HASH-SECRET", "DIR-TOTP-SECRET", "ROW-HASH-SECRET", "ROW-TOTP-SECRET", "SMTP-SECRET-VALUE"]) expect(text).not.toContain(secret);
    for (const l of p.logins) expect(Object.keys(l).sort()).toEqual(["email", "id", "name"]);
    for (const u of p.backup.tables.users) { expect(u.passwordHash ?? null).toBeNull(); expect(u.totpSecret ?? null).toBeNull(); }
    // The SMTP password stays here; the mail settings arrive off until someone enters it again.
    expect(p.backup.tables.email_settings).toEqual([expect.objectContaining({ password: null, enabled: false, host: "smtp.example.com" })]);
    expect((await q(`SELECT password FROM public.email_settings`)).rows[0].password).toBe("SMTP-SECRET-VALUE"); // the source is untouched
  });

  it("a login deleted between the snapshot and the directory read leaves its row unlinked in the package (amendment 1)", async () => {
    const { buildPackage, validatePackage } = await lib();
    const p = await buildPackage({ scheduleId: SRC, actorLoginId: "ladmin" }, { afterSnapshot: async () => { await q(`DELETE FROM yosched_dir.logins WHERE id = 'lgone'`); } });
    expect(p.logins.map((l) => l.id)).not.toContain("lgone");
    expect(p.backup.tables.users.find((u) => u.id === "ugone")).toEqual(expect.objectContaining({ loginId: null })); // unlinked; the import makes it inactive
    expect(() => validatePackage(JSON.parse(JSON.stringify(p)))).not.toThrow(); // the producer passes its own consumer (PLAN test 12)
  });
});

describe("card #612 S5a: restore paths and the import validator refuse the wrong kind of file (PLAN test 3, 8)", () => {
  it("a schedule restore and a logins restore name a package instead of restoring it", async () => {
    const { buildPackage } = await lib();
    const { validatePayload } = await import("@/lib/backup/tables");
    const { validateDirectoryPayload } = await import("@/lib/backup/directory");
    const p = JSON.parse(JSON.stringify(await buildPackage({ scheduleId: SRC, actorLoginId: "ladmin" })));
    expect(() => validatePayload(p, [], [])).toThrow(/schedule package/);
    expect(() => validateDirectoryPayload(p, [])).toThrow(/schedule package/);
  });

  it("an import refuses a plain schedule backup and a logins backup, and makes nothing", async () => {
    const { snapshotPayload } = await import("@/lib/backup/service");
    const { runInScheduleId } = await import("@/lib/schedule-context");
    const { encodeBackup, BackupFileError } = await import("@/lib/backup/format");
    const plain = await encodeBackup(await runInScheduleId(SRC, () => snapshotPayload()), PASS, { N: 1024 });
    const logins = await encodeBackup({ kind: "directory", format: 4, migrations: [], tables: { logins: [] }, counts: { logins: 0 } }, PASS, { N: 1024 });
    const [s, n] = [await scheduleCount(), await schemaCount()];
    await expect(imp(plain, { slug: "plain" })).rejects.toBeInstanceOf(BackupFileError);
    await expect(imp(logins, { slug: "logins" })).rejects.toBeInstanceOf(BackupFileError);
    expect([await scheduleCount(), await schemaCount()]).toEqual([s, n]);
  });

  it.each([
    ["a wrong passphrase", null],
    ["a listed login nobody uses", (p: Record<string, unknown>) => { (p.logins as unknown[]).push({ id: "lnone", email: "user-10@example.com", name: "Nobody" }); }],
    ["a row naming an unlisted login", (p: Record<string, unknown>) => { p.logins = (p.logins as { id: string }[]).filter((l) => l.id !== "lstaff"); }],
    ["the same email twice", (p: Record<string, unknown>) => { (p.logins as { email: string }[])[1].email = (p.logins as { email: string }[])[0].email; }],
    ["an extra key", (p: Record<string, unknown>) => { p.extra = 1; }],
    ["a login with a password hash", (p: Record<string, unknown>) => { ((p.logins as Record<string, unknown>[])[0]).passwordHash = "x"; }],
    ["a users row with a password hash", (p: Record<string, unknown>) => { ((p.backup as { tables: { users: Record<string, unknown>[] } }).tables.users[0]).passwordHash = "x"; }],
    ["a damaged shape", (p: Record<string, unknown>) => { p.logins = "everyone"; }],
  ])("refuses %s (422), making nothing", async (_label, edit) => {
    const { BackupFileError } = await import("@/lib/backup/format");
    const bytes = await packageBytes(edit ?? undefined);
    const [s, n] = [await scheduleCount(), await schemaCount()];
    const run = edit ? imp(bytes, { slug: "damaged" }) : (await lib()).importPackage({ bytes, passphrase: "not the right passphrase", companyId: B, name: "x", slug: "damaged", withAccess: true, creator: creator("ladmin") });
    await expect(run).rejects.toBeInstanceOf(BackupFileError);
    expect([await scheduleCount(), await schemaCount()]).toEqual([s, n]);
  }, 60_000);

  it("refuses a package from a newer or an older YoSched (409), making nothing (PLAN test 7)", async () => {
    const { BackupConflictError } = await import("@/lib/backup/format");
    const [s, n] = [await scheduleCount(), await schemaCount()];
    const older = await packageBytes((p) => { (p.backup as { migrations: string[] }).migrations.pop(); });
    const newer = await packageBytes((p) => { (p.backup as { migrations: string[] }).migrations.push("29990101000000_from_the_future"); });
    await expect(imp(older, { slug: "older" })).rejects.toThrow(/other server/);
    await expect(imp(newer, { slug: "newer" })).rejects.toBeInstanceOf(BackupConflictError);
    await expect(imp(newer, { slug: "newer" })).rejects.toThrow(/newer YoSched/);
    expect([await scheduleCount(), await schemaCount()]).toEqual([s, n]);
  }, 60_000);
});

describe("card #612 S5a: importing a schedule package", () => {
  it("round trip into another company: every table as packaged, no backup key, the creator an active Admin, nobody signed out (PLAN test 4)", async () => {
    const { decodeBackup } = await import("@/lib/backup/format");
    const bytes = await packageBytes();
    const p = await decodeBackup(bytes, PASS) as { backup: { tables: Record<string, Record<string, unknown>[]> } };
    const before = await versions();
    const made = await imp(bytes, { slug: "moved" });
    const s = made.schemaName;
    expect((await q(`SELECT status, "companyId" FROM yosched_dir.schedules WHERE id = $1`, [made.id])).rows[0]).toEqual({ status: "ready", companyId: B });
    for (const [t, rows] of Object.entries(p.backup.tables)) {
      expect({ t, n: (await q(`SELECT count(*)::int n FROM ${s}."${t}"`)).rows[0].n }).toEqual({ t, n: rows.length });
    }
    expect((await q(`SELECT name FROM ${s}.staff ORDER BY id`)).rows).toEqual((await q(`SELECT name FROM public.staff ORDER BY id`)).rows);
    expect((await q(`SELECT "autoEnabled", "publicKey", "keyId" FROM ${s}.backup_settings`)).rows).toEqual([{ autoEnabled: true, publicKey: null, keyId: null }]); // card #796 S5: on, nobody's choice
    expect((await q(`SELECT u."isActive", g.name FROM ${s}.users u JOIN ${s}.groups g ON g.id = u."groupId" WHERE u."loginId" = 'ladmin'`)).rows).toEqual([{ isActive: true, name: "Admin" }]);
    expect(await versions()).toEqual(before);
    expect((await q(`SELECT "loginId" FROM public.users WHERE id = 'ustf'`)).rows[0].loginId).toBe("lstaff"); // the source is untouched
  }, 60_000);

  it("with access: links by EXACT email only; unknown and differently cased emails are listed, unlinked (PLAN test 5)", async () => {
    // The package as another server would send it: lstaff's email there differs from ours only in case,
    // and one person has no login here at all. Their ids are the other server's.
    const bytes = await packageBytes((p) => {
      for (const l of p.logins as { id: string; email: string }[]) {
        if (l.id === "lstaff") l.email = "User-9@Example.com"; // here: user-9@example.com
        if (l.id === "ldel") l.email = "user-11@example.com"; // no login here
      }
    });
    const made = await imp(bytes, { slug: "linked" });
    const rows = (await q(`SELECT id, "loginId", "isActive" FROM ${made.schemaName}.users ORDER BY id`)).rows;
    expect(rows).toEqual(expect.arrayContaining([
      { id: "uadm", loginId: "ladmin", isActive: true },
      { id: "umix", loginId: "lmix", isActive: false }, // User-5@Example.com on both: linked, inactive as in the file
      { id: "uca", loginId: "lca", isActive: true },
      { id: "ustf", loginId: null, isActive: false },
      { id: "udel", loginId: null, isActive: false },
    ]));
    expect(made.notLinked).toEqual(expect.arrayContaining([
      { email: "User-9@Example.com", name: "Staff", reason: "no login here" },
      { email: "user-11@example.com", name: "Deleted Later", reason: "no login here" },
    ]));
    const log = (await q(`SELECT "actorLoginId", "targetLoginId", action FROM yosched_dir.access_log WHERE "scheduleId" = $1 ORDER BY "targetLoginId"`, [made.id])).rows;
    expect(log).toEqual([
      { actorLoginId: "ladmin", targetLoginId: "lca", action: "grant" },
      { actorLoginId: "ladmin", targetLoginId: "lmix", action: "grant" },
    ]);
  }, 60_000);

  it("a company administrator imports into their own company and links the same people a server administrator does", async () => {
    const bytes = await packageBytes();
    const bySa = await imp(bytes, { slug: "by-sa", companyId: main, by: "ladmin" });
    const byCa = await imp(bytes, { slug: "by-ca", companyId: main, by: "lca" });
    const links = async (s: string) => (await q(`SELECT id, "loginId" FROM ${s}.users ORDER BY id`)).rows;
    expect(await links(byCa.schemaName)).toEqual(await links(bySa.schemaName));
    expect((await q(`SELECT g.name FROM ${byCa.schemaName}.users u JOIN ${byCa.schemaName}.groups g ON g.id = u."groupId" WHERE u."loginId" = 'lca'`)).rows).toEqual([{ name: "Admin" }]);
  }, 120_000);

  it("without access: only the creator, on their own row (no extra row), can sign in (PLAN test 6, amendment 3)", async () => {
    const made = await imp(await packageBytes(), { slug: "bare", withAccess: false });
    const rows = (await q(`SELECT id, "loginId", "isActive" FROM ${made.schemaName}.users ORDER BY id`)).rows;
    expect(rows.filter((r) => r.loginId !== null)).toEqual([{ id: "uadm", loginId: "ladmin", isActive: true }]);
    expect(rows.length).toBe((await q(`SELECT count(*)::int n FROM public.users`)).rows[0].n);
    expect(made.notLinked.every((x) => x.reason === "not chosen")).toBe(true);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.access_log WHERE "scheduleId" = $1`, [made.id])).rows[0].n).toBe(0);
  }, 60_000);

  it("a failure while filling the schedule, or in the ready flip, leaves nothing behind (PLAN test 10)", async () => {
    const bytes = await packageBytes();
    const [s, n] = [await scheduleCount(), await schemaCount()];
    await expect(imp(bytes, { slug: "boom1" }, { afterReplace: async () => { throw new Error("injected"); } })).rejects.toThrow("injected");
    await expect(imp(bytes, { slug: "boom2" }, { inFlip: async () => { throw new Error("injected in flip"); } })).rejects.toThrow("injected in flip");
    expect([await scheduleCount(), await schemaCount()]).toEqual([s, n]);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.access_log WHERE action = 'grant' AND "scheduleId" NOT IN (SELECT id FROM yosched_dir.schedules)`)).rows[0].n).toBe(0);
  }, 60_000);

  it("a login deleted between the matching and the flip is unlinked by the flip and not logged (PLAN test 11)", async () => {
    const bytes = await packageBytes();
    const made = await imp(bytes, { slug: "late-delete" }, { afterMapping: async () => { await q(`DELETE FROM yosched_dir.logins WHERE id = 'ldel'`); } });
    expect((await q(`SELECT "loginId", "isActive" FROM ${made.schemaName}.users WHERE id = 'udel'`)).rows[0]).toEqual({ loginId: null, isActive: false });
    expect((await q(`SELECT 1 FROM yosched_dir.access_log WHERE "scheduleId" = $1 AND "targetLoginId" = 'ldel'`, [made.id])).rowCount).toBe(0);
  }, 60_000);
});

describe("card #612 S5a: the import routes (PLAN test 9, 13; amendment 2)", () => {
  const url = (p: string, companyId = B) => `http://localhost/api${p}?companyId=${encodeURIComponent(companyId)}`;
  const form = async (fields: Record<string, string>, bytes?: Buffer) => {
    const f = new FormData();
    if (bytes) f.set("file", new Blob([new Uint8Array(bytes)]), "x.yosched-backup");
    for (const [k, v] of Object.entries(fields)) f.set(k, v);
    return f;
  };

  it("refuses before reading the body: signed out (401), another company's administrator (403), too large (413)", async () => {
    const { POST } = await import("@/app/api/dir/schedules/import/route");
    const { POST: CHECK } = await import("@/app/api/dir/schedules/import/check/route");
    const req = (headers: Record<string, string> = {}) => new Request(url("/import"), { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x", ...headers }, body: unreadable(), duplex: "half" } as RequestInit);
    as(""); expect((await POST(req())).status).toBe(401);
    as("lca"); expect((await POST(req())).status).toBe(403);
    as("lca"); expect((await CHECK(req())).status).toBe(403);
    as("lcb"); expect((await POST(req({ "content-length": String(200 * 1024 * 1024) }))).status).toBe(413);
  });

  it("imports (201) with the people it couldn't link; a taken address is 409; a check makes nothing", async () => {
    const { POST } = await import("@/app/api/dir/schedules/import/route");
    const { POST: CHECK } = await import("@/app/api/dir/schedules/import/check/route");
    const bytes = await packageBytes();
    as("lcb");
    const n = await scheduleCount();
    const checked = await CHECK(new Request(url("/import/check"), { method: "POST", body: await form({ passphrase: PASS }, bytes) }));
    expect(checked.status).toBe(200);
    expect(await checked.json()).toEqual(expect.objectContaining({ source: expect.objectContaining({ scheduleSlug: expect.any(String) }), logins: expect.any(Number), matchedHere: expect.any(Number) }));
    expect(await scheduleCount()).toBe(n);
    const ok = await POST(new Request(url("/import"), { method: "POST", body: await form({ passphrase: PASS, name: "Routed", slug: "routed", withAccess: "true" }, bytes) }));
    expect(ok.status).toBe(201);
    const body = await ok.json();
    expect(body).toEqual(expect.objectContaining({ id: expect.any(String), address: "bee/routed", notLinked: expect.any(Array) }));
    const again = await POST(new Request(url("/import"), { method: "POST", body: await form({ passphrase: PASS, name: "Routed", slug: "routed", withAccess: "true" }, bytes) }));
    expect(again.status).toBe(409);
  }, 120_000);
});

describe("card #612 S5a: one grant rule for manage access and import", () => {
  it("changeAccess and importPackage both ask loginMayBeGranted", () => {
    const src = (f: string) => readFileSync(path.join(process.cwd(), f), "utf8");
    expect(src("src/lib/directory/access.ts")).toMatch(/loginMayBeGranted\(/);
    expect(src("src/lib/directory/schedule-package.ts")).toMatch(/loginMayBeGranted\(/);
  });
});

describe("card #672: Check refuses what Import refuses; the recovery hint works", () => {
  it.each([
    ["no table counts", (p: Record<string, unknown>) => { delete (p.backup as Record<string, unknown>).counts; }],
    ["a count that doesn't match its table", (p: Record<string, unknown>) => { (p.backup as { counts: Record<string, number> }).counts.users += 1; }],
    ["a table that isn't a list", (p: Record<string, unknown>) => { (p.backup as { tables: Record<string, unknown> }).tables.staff = "nobody"; }],
    ["a count for a missing table", (p: Record<string, unknown>) => { (p.backup as { counts: Record<string, number> }).counts.not_a_table = 0; }],
  ])("Check refuses a package with %s (as Import does)", async (_label, edit) => {
    const { checkPackage } = await lib();
    const { BackupFileError } = await import("@/lib/backup/format");
    const bytes = await packageBytes(edit);
    await expect(checkPackage(bytes, PASS)).rejects.toBeInstanceOf(BackupFileError);
    await expect(imp(bytes, { slug: "uncounted" })).rejects.toBeInstanceOf(BackupFileError);
  }, 60_000);

  it("after an import, the page sends people to the new schedule's Users page to link their own row (granting first would make a second row)", () => {
    const ui = readFileSync(path.join(process.cwd(), "src/app/admin/[company]/company-view.tsx"), "utf8") // card #719: moved;
    expect(ui).toMatch(/\/\$\{imported\.address\}\/users/);
    expect(ui).not.toMatch(/grant it above; then link/);
  });
});
