import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { NextResponse } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #796 S3: a company's own backup key, made, checked, replaced and removed on the company page by the
// company's administrators and the server administrators. Only a checked key locks files (a schedule's, and in
// S4 the company's own); a key waiting to be checked never does; a removed key locks nothing new. The key rides
// the server's backup (directory format 9). On a REAL Postgres (a private embedded server; never the live one),
// through the real routes.

const st = vi.hoisted(() => ({ who: { loginId: "ladmin", isServerAdmin: true } as { loginId: string; isServerAdmin: boolean } }));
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
let SID: string;
let MAIN: string;
const OTHER = "co-other-796";
const GONE = "co-gone-796";
const KPASS = "a key passphrase long enough";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { st.who = { loginId, isServerAdmin }; };

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  ({ id: SID, companyId: MAIN } = (await q(`SELECT id, "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0]);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "updatedAt") VALUES ($1, 'other796', 'Other', now())`, [OTHER]);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "deletedAt", "updatedAt") VALUES ($1, 'gone796', 'Gone', now(), now())`, [GONE]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now()),
    ('lca', 'user-3@example.com', 'Company Admin', false, now()),
    ('lother', 'user-6@example.com', 'Other Admin', false, now()),
    ('lplain', 'user-7@example.com', 'Plain Person', false, now())`);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca'), ($2, 'lother'), ($3, 'lca')`, [MAIN, OTHER, GONE]);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
}, 240_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

const routes = () => import("@/app/api/dir/companies/backup-key/route");
const verifyRoute = () => import("@/app/api/dir/companies/backup-key/verify/route");

async function view(companyId = MAIN) {
  const { GET } = await routes();
  return GET(new Request(`http://t/api/dir/companies/backup-key?companyId=${encodeURIComponent(companyId)}`));
}
async function make(companyId = MAIN, passphrase = KPASS) {
  const { POST } = await routes();
  return POST(new Request(`http://t/api/dir/companies/backup-key?companyId=${encodeURIComponent(companyId)}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ companyId, passphrase }) }));
}
async function remove(keyId: string | null, companyId = MAIN) {
  const { DELETE } = await routes();
  return DELETE(new Request(`http://t/api/dir/companies/backup-key?companyId=${encodeURIComponent(companyId)}`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ companyId, keyId }) }));
}
async function check(file: Buffer, passphrase = KPASS, companyId = MAIN) {
  const { POST } = await verifyRoute();
  const form = new FormData();
  form.set("keyfile", new Blob([new Uint8Array(file)]), "k.yosched-key");
  form.set("passphrase", passphrase);
  return POST(new Request(`http://t/api/dir/companies/backup-key/verify?companyId=${encodeURIComponent(companyId)}`, { method: "POST", body: form }));
}
const lock = async () => (await import("@/lib/backup/schedule-keys")).scheduleLockKeys(SID);
const row = async (companyId = MAIN) => (await q(`SELECT "keyId", "verifiedAt", "pendingKeyId" FROM yosched_dir.company_backup_keys WHERE "companyId" = $1`, [companyId])).rows[0] ?? null;
const carried = async () => {
  const { readCompanyBackupPart } = await import("@/lib/backup/company-backup-part");
  const { dirPrisma } = await import("@/lib/directory/client");
  const db = { query: <T,>(sql: string, ...p: unknown[]) => dirPrisma().$queryRawUnsafe<T[]>(sql, ...p), exec: (sql: string, ...p: unknown[]) => dirPrisma().$executeRawUnsafe(sql, ...p) };
  return (await readCompanyBackupPart(db as never))!.keys.filter((k) => k.companyId === MAIN).map((k) => k.keyId);
};

describe("card #796 S3: a company's own backup key", () => {
  it("make → waits to be checked and locks nothing; a wrong key file is refused; checked → locks the schedule's files and rides the server backup", async () => {
    as("lca");
    let v = await (await view()).json();
    expect(v).toMatchObject({ key: null, pendingKey: null });

    // A short passphrase makes nothing.
    expect((await make(MAIN, "short")).status).toBe(422);
    expect(await row()).toBeNull();

    const res = await make();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(res.headers.get("content-disposition")).toMatch(/^attachment; filename="YoSched company key \d{4}-\d{2}-\d{2} [0-9a-f]{16}\.yosched-key"$/);
    const file1 = Buffer.from(await res.arrayBuffer());
    v = await (await view()).json();
    expect(v.key).toBeNull();
    expect(v.pendingKey.keyId).toMatch(/^[0-9a-f]{16}$/);
    const k1 = v.pendingKey.keyId as string;
    expect(await row()).toMatchObject({ keyId: null, verifiedAt: null, pendingKeyId: k1 });
    expect((await lock()).company).toBeNull(); // waiting: locks nothing
    expect(await carried()).toEqual([]); // and is not carried

    // Another key file, or the wrong passphrase: refused, still waiting.
    const { createBackupKey } = await import("@/lib/backup/format");
    const stranger = await createBackupKey(KPASS, { N: 1024 });
    expect((await check(stranger.keyFile)).status).toBe(422);
    expect((await check(file1, "not the passphrase at all")).status).toBe(422);
    expect(await row()).toMatchObject({ keyId: null, pendingKeyId: k1 });

    const ok = await check(file1);
    expect(ok.status).toBe(200);
    v = await ok.json();
    expect(v.key.keyId).toBe(k1);
    expect(v.key.verifiedAt).toBeTruthy();
    expect(v.pendingKey).toBeNull();
    expect((await lock()).company?.keyId).toBe(k1);
    expect(await carried()).toEqual([k1]);

    // Checking again with nothing waiting: refused (409), nothing changes.
    expect((await check(file1)).status).toBe(409);
  }, 120_000);

  it("replace keeps the old key until the new one is checked; remove (with the key the page showed) leaves the server's key only", async () => {
    as("ladmin", true); // a server administrator manages every company
    const k1 = (await (await view()).json()).key.keyId as string;
    const res = await make();
    expect(res.status).toBe(200);
    const file2 = Buffer.from(await res.arrayBuffer());
    let v = await (await view()).json();
    const k2 = v.pendingKey.keyId as string;
    expect(k2).not.toBe(k1);
    expect(v.key.keyId).toBe(k1);
    expect((await lock()).company?.keyId).toBe(k1);
    expect((await check(file2)).status).toBe(200);
    expect((await lock()).company?.keyId).toBe(k2);

    // A page that still shows the old key can't remove the new one.
    expect((await remove(k1)).status).toBe(409);
    expect((await lock()).company?.keyId).toBe(k2);
    const gone = await remove(k2);
    expect(gone.status).toBe(200);
    v = await gone.json();
    expect(v.key).toBeNull();
    expect((await lock()).company).toBeNull();
    expect(await carried()).toEqual([]);
  }, 120_000);

  it("only the company's administrators and the server administrators: others are refused before anything is read or made", async () => {
    for (const who of ["lother", "lplain"]) {
      as(who);
      expect((await view()).status).toBe(403);
      expect((await make()).status).toBe(403);
      expect((await remove("0123456789abcdef")).status).toBe(403);
      expect((await check(Buffer.from("x"))).status).toBe(403);
    }
    expect(await row()).toMatchObject({ keyId: null, pendingKeyId: null });
    as("lother");
    expect((await view(OTHER)).status).toBe(200); // its own company
    as("");
    expect((await view()).status).toBe(401);
  }, 120_000);

  it("a deleted company is refused (410), also when it is deleted after the route's check", async () => {
    as("lca");
    expect((await view(GONE)).status).toBe(410);
    expect((await make(GONE)).status).toBe(410);
    expect((await view("no-such-company")).status).toBe(400);
    // The service rechecks inside its transaction.
    const { createCompanyPendingKey, CompanyKeyError } = await import("@/lib/backup/company-key");
    const { getDirEpoch } = await import("@/lib/directory/logins");
    const actor = { loginId: "lca", sv: 0, ep: await getDirEpoch() };
    await expect(createCompanyPendingKey(actor, GONE, KPASS)).rejects.toBeInstanceOf(CompanyKeyError);
    // And the authority: a company administrator of another company.
    await expect(createCompanyPendingKey({ ...actor, loginId: "lother" }, MAIN, KPASS)).rejects.toMatchObject({ status: 403 });
    expect(await row(GONE)).toBeNull();
  }, 120_000);

  it("an oversized key file is refused before it is read", async () => {
    as("lca");
    const { MAX_KEY_FILE_BYTES } = await import("@/lib/backup/format");
    expect((await check(Buffer.alloc(MAX_KEY_FILE_BYTES + 70_000, 1))).status).toBe(413);
  }, 60_000);
});
