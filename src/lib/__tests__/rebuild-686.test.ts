import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "../backup/engine";
import { buildDirectoryPayload, dirMigrations, type DirectoryPayload } from "../backup/directory";

// Card #686: a server administrator rebuilds the companies and schedules a logins backup (format 5)
// names and this server doesn't have: same ids, names and addresses (old ones stay reserved), each
// schedule empty with the administrator in its Admin group, ready for that schedule's own backup.
// A failed run keeps the row and its addresses ('rebuilding') and resumes; it never drops data it
// did not make. No schedule becomes ready while first-run setup is open. Real Postgres; never live.

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const asDb = (): Db => ({
  query: async <T,>(sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rows as T[],
  exec: async (sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rowCount ?? 0,
});
const codec = { reveal: (s: string) => s.replace(/^enc:/, ""), protect: (s: string) => `enc:${s}` };
const meta = { appVersion: "t", createdAt: "2026-12-04T00:00:00Z" };

const NORTH = "cnorth000000000000000000";
const SOUTH = "csouth000000000000000000";
const SA = "sa00000000000000000000aa";
const SB = "sb00000000000000000000bb";
const SC = "sc00000000000000000000cc";

async function actor(loginId = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [loginId])).rows[0].sessionVersion as number;
  return { loginId, sv, ep: await getDirEpoch() };
}

/** This server's own logins backup, plus two companies and three schedules it doesn't have. */
async function file(): Promise<DirectoryPayload> {
  const d = asDb();
  const p = structuredClone(await buildDirectoryPayload(d, await dirMigrations(d), codec, meta));
  const m = p.directory!;
  // What this server already rebuilt is in its own backup: the file names each entry once.
  const mine = new Set([NORTH, SOUTH, SA, SB, SC]);
  m.companies = m.companies.filter((c) => !mine.has(c.id));
  m.schedules = m.schedules.filter((s) => !mine.has(s.id));
  m.companyAddresses = m.companyAddresses.filter((a) => !mine.has(a.companyId));
  m.scheduleAddresses = m.scheduleAddresses.filter((a) => !mine.has(a.scheduleId));
  p.companyAdmins = (p.companyAdmins ?? []).filter((a) => !mine.has(a.companyId));
  p.companyAdmins.push({ companyId: NORTH, companySlug: "north", loginId: "lco" });
  // Card #719: format 6 carries the deleted flags (none deleted here).
  m.companies.push({ id: NORTH, slug: "north", name: "North", deletedAt: null }, { id: SOUTH, slug: "south", name: "South", deletedAt: null });
  m.companyAddresses.push(
    { slug: "north", companyId: NORTH, live: true }, { slug: "north-old", companyId: NORTH, live: false },
    { slug: "south", companyId: SOUTH, live: true });
  m.schedules.push(
    { id: SA, companyId: NORTH, slug: "a", name: "Alpha", schemaName: `s_${SA}`, deletedAt: null, deletedWithCompany: false },
    { id: SB, companyId: NORTH, slug: "b", name: "Bravo", schemaName: `s_${SB}`, deletedAt: null, deletedWithCompany: false },
    { id: SC, companyId: SOUTH, slug: "c", name: "Charlie", schemaName: `s_${SC}`, deletedAt: null, deletedWithCompany: false });
  m.scheduleAddresses.push(
    { companyId: NORTH, slug: "a", scheduleId: SA, live: true }, { companyId: NORTH, slug: "a-old", scheduleId: SA, live: false },
    { companyId: NORTH, slug: "b", scheduleId: SB, live: true },
    { companyId: SOUTH, slug: "c", scheduleId: SC, live: true });
  return p;
}
const status = async (id: string) => (await q(`SELECT status FROM yosched_dir.schedules WHERE id = $1`, [id])).rows[0]?.status ?? null;
const schemaExists = async (s: string) => (await q(`SELECT 1 FROM pg_namespace WHERE nspname = $1`, [s])).rowCount === 1;
const loginsHash = async () => (await q(`SELECT md5(string_agg(l::text, '|' ORDER BY id)) h FROM yosched_dir.logins l`)).rows[0].h as string;
/** Remove what a test rebuilt (rows, addresses by cascade, schemas), so each test starts from this server alone. */
async function reset() {
  for (const id of [SA, SB, SC]) await q(`DROP SCHEMA IF EXISTS "s_${id}" CASCADE`);
  await q(`DELETE FROM yosched_dir.schedules WHERE id = ANY($1)`, [[SA, SB, SC]]);
  await q(`DELETE FROM yosched_dir.company_admins WHERE "companyId" = ANY($1)`, [[NORTH, SOUTH]]);
  await q(`DELETE FROM yosched_dir.companies WHERE id = ANY($1)`, [[NORTH, SOUTH]]);
}

beforeAll(async () => {
  // The first schedule has a user: first-run setup is closed (the first schedule's backup is in).
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES
      ('ufirst', 'user-1@example.com', 'First', 'hash-1', 'gadmin', true, now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-2@example.com', 'Server Admin', true, now()),
    ('lother', 'user-3@example.com', 'Other', false, now()),
    ('lco', 'user-4@example.com', 'Company Admin', false, now())
    ON CONFLICT (id) DO NOTHING`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

describe("card #686: rebuilding the companies and schedules a logins backup names", () => {
  it("recreates the same ids, names and addresses; each schedule ready and empty with the administrator in Admin; logins unchanged", async () => {
    await reset();
    const { rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    const before = await loginsHash();
    const r = await rebuildFromLoginsBackup(await actor(), await file());
    expect(r).toMatchObject({ companies: 2, schedules: 3, done: [SA, SB, SC], unfinished: [] });
    expect((await q(`SELECT id, slug, name, status FROM yosched_dir.companies WHERE id = ANY($1) ORDER BY id`, [[NORTH, SOUTH]])).rows).toEqual([
      { id: NORTH, slug: "north", name: "North", status: "active" }, { id: SOUTH, slug: "south", name: "South", status: "active" }]);
    expect((await q(`SELECT slug, live FROM yosched_dir.company_addresses WHERE "companyId" = $1 ORDER BY slug`, [NORTH])).rows).toEqual([
      { slug: "north", live: true }, { slug: "north-old", live: false }]);
    expect((await q(`SELECT id, "companyId", slug, name, "schemaName", status FROM yosched_dir.schedules WHERE id = ANY($1) ORDER BY id`, [[SA, SB, SC]])).rows).toEqual([
      { id: SA, companyId: NORTH, slug: "a", name: "Alpha", schemaName: `s_${SA}`, status: "ready" },
      { id: SB, companyId: NORTH, slug: "b", name: "Bravo", schemaName: `s_${SB}`, status: "ready" },
      { id: SC, companyId: SOUTH, slug: "c", name: "Charlie", schemaName: `s_${SC}`, status: "ready" }]);
    expect((await q(`SELECT slug, live FROM yosched_dir.schedule_addresses WHERE "scheduleId" = $1 ORDER BY slug`, [SA])).rows).toEqual([
      { slug: "a", live: true }, { slug: "a-old", live: false }]);
    for (const id of [SA, SB, SC]) {
      const users = (await q(`SELECT u."loginId", g.name grp FROM "s_${id}".users u JOIN "s_${id}".groups g ON g.id = u."groupId"`)).rows;
      expect(users).toEqual([{ loginId: "ladmin", grp: "Admin" }]);
      expect((await q(`SELECT count(*)::int n FROM "s_${id}".staff`)).rows[0].n).toBe(0);
    }
    expect(await loginsHash()).toBe(before);
    // The recreated company's administrators from the file (whose logins are here).
    expect((await q(`SELECT "loginId" FROM yosched_dir.company_admins WHERE "companyId" = $1`, [NORTH])).rows).toEqual([{ loginId: "lco" }]);
    // Running it again finds nothing missing and changes nothing.
    const again = await rebuildFromLoginsBackup(await actor(), await file());
    expect(again).toMatchObject({ companies: 0, schedules: 0, done: [], unfinished: [] });
  }, 60_000);

  it("skips and counts what this server holds; never drops a storage area it did not make", async () => {
    await reset();
    const { rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    const { createCompany } = await import("@/lib/directory/company-admin");
    // The file comes from the old server: made before this server's own companies below exist.
    const f = await file();
    // South's address is another company's here; s_<SB> already exists with data in it.
    const other = await createCompany(await actor(), { name: "Elsewhere", slug: "south" });
    await q(`CREATE SCHEMA "s_${SB}"`);
    await q(`CREATE TABLE "s_${SB}".keep (v int)`);
    await q(`INSERT INTO "s_${SB}".keep VALUES (7)`);
    // An old address of North is held here by another company: skipped and counted, the rest kept.
    const holder = await createCompany(await actor(), { name: "Holder", slug: "north-old" });
    const r = await rebuildFromLoginsBackup(await actor(), f);
    expect(r.skippedAddresses).toBe(1);
    expect((await q(`SELECT slug FROM yosched_dir.company_addresses WHERE "companyId" = $1 ORDER BY slug`, [NORTH])).rows).toEqual([{ slug: "north" }]);
    await q(`DELETE FROM yosched_dir.companies WHERE id = $1`, [holder.id]);
    expect(r.companies).toBe(1); // North; South's address is held here
    expect(r.skipped).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "company", id: SOUTH }),
      expect.objectContaining({ kind: "schedule", id: SC }), // its company was skipped
      expect.objectContaining({ kind: "schedule", id: SB }), // its storage area exists
    ]));
    expect(r.done).toEqual([SA]);
    expect(await status(SB)).toBeNull();
    expect((await q(`SELECT v FROM "s_${SB}".keep`)).rows).toEqual([{ v: 7 }]);
    expect((await q(`SELECT slug FROM yosched_dir.company_addresses WHERE "companyId" = $1`, [other.id])).rows).toEqual([{ slug: "south" }]);
    await q(`DROP SCHEMA "s_${SB}" CASCADE`);
    await q(`DELETE FROM yosched_dir.companies WHERE id = $1`, [other.id]);
  }, 60_000);

  it("a failure keeps the row and its addresses reserved; startup cleanup leaves it; Resume finishes; Discard removes it", async () => {
    await reset();
    const { rebuildFromLoginsBackup, resumeRebuilding, discardRebuilding } = await import("@/lib/directory/rebuild");
    const { cleanupAbandonedProvisioning, provisioningClient, provisionSchedule, SlugTakenError } = await import("@/lib/directory/provision");
    const r = await rebuildFromLoginsBackup(await actor(), await file(), {
      beforeFlip: async (_c, _schema, id) => { if (id === SB) throw new Error("injected failure"); },
    });
    expect(r.done).toEqual([SA]);
    expect(r.unfinished).toEqual([SB, SC]);
    expect(r.error).toMatch(/injected failure/);
    expect(await status(SB)).toBe("rebuilding");
    expect(await status(SC)).toBe("rebuilding");
    // The manage page lists them for a server administrator only.
    const { manageOverview } = await import("@/lib/directory/manage-overview");
    expect((await manageOverview("ladmin", { serverAdmin: true })).rebuilding.map((x) => x.id)).toEqual([SB, SC]);
    expect((await manageOverview("ladmin", { serverAdmin: true })).rebuilding[0]).toMatchObject({ companyName: "North", slug: "b", name: "Bravo" });
    expect((await manageOverview("lco")).rebuilding).toEqual([]);
    // Its address stays reserved: a new schedule can't take it.
    await expect(provisionSchedule({ companyId: NORTH, name: "Thief", slug: "b", creator: { loginId: "ladmin", name: "A" } }))
      .rejects.toBeInstanceOf(SlugTakenError);
    const c = await provisioningClient();
    try { await cleanupAbandonedProvisioning(c); } finally { await c.end(); }
    expect(await status(SB)).toBe("rebuilding");
    expect(await resumeRebuilding(await actor(), SB)).toEqual({ id: SB, status: "ready" });
    expect(await status(SB)).toBe("ready");
    // Resume or Discard of a ready schedule is refused and changes nothing.
    await expect(resumeRebuilding(await actor(), SB)).rejects.toThrow();
    await expect(discardRebuilding(await actor(), SB)).rejects.toThrow();
    expect(await status(SB)).toBe("ready");
    expect(await schemaExists(`s_${SB}`)).toBe(true);
    // Discard: the row, its storage area and its addresses go.
    await discardRebuilding(await actor(), SC);
    expect(await status(SC)).toBeNull();
    expect(await schemaExists(`s_${SC}`)).toBe(false);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.schedule_addresses WHERE "scheduleId" = $1`, [SC])).rows[0].n).toBe(0);
  }, 60_000);

  it("the whole call holds the provisioning lock once at a time and releases it (no wait on itself)", async () => {
    await reset();
    const { rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    const { PROVISION_LOCK_SQL } = await import("@/lib/directory/provision");
    const started = Date.now();
    const r = await rebuildFromLoginsBackup(await actor(), await file());
    expect(r.unfinished).toEqual([]);
    expect(Date.now() - started).toBeLessThan(55_000); // a self-wait would hit the 60 s lock wait
    const c = pg.newClient(); await c.connect();
    try { expect((await c.query(`SELECT pg_try_advisory_lock(${PROVISION_LOCK_SQL}) ok`)).rows[0].ok).toBe(true); } finally { await c.end(); }
  }, 60_000);

  it("only a signed-in server administrator, rechecked after the wait and before the flip", async () => {
    await reset();
    const { rebuildFromLoginsBackup, resumeRebuilding, discardRebuilding } = await import("@/lib/directory/rebuild");
    const { SessionEndedError, NotServerAdminError } = await import("@/lib/directory/dir-write");
    await expect(rebuildFromLoginsBackup(await actor("lother"), await file())).rejects.toBeInstanceOf(NotServerAdminError);
    const stale = await actor();
    await q(`UPDATE yosched_dir.logins SET "sessionVersion" = "sessionVersion" + 1 WHERE id = 'ladmin'`);
    await expect(rebuildFromLoginsBackup(stale, await file())).rejects.toBeInstanceOf(SessionEndedError);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.companies WHERE id = ANY($1)`, [[NORTH, SOUTH]])).rows[0].n).toBe(0);
    // Leave SB rebuilding, then revoke the administrator during the migration of a Resume.
    await rebuildFromLoginsBackup(await actor(), await file(), {
      beforeFlip: async (_c, _s, id) => { if (id === SB) throw new Error("injected failure"); } });
    const me = await actor();
    await expect(resumeRebuilding(me, SB, {
      beforeFlip: async () => { await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'ladmin'`); },
    })).rejects.toBeInstanceOf(NotServerAdminError);
    expect(await status(SB)).toBe("rebuilding");
    await expect(discardRebuilding(me, SB)).rejects.toBeInstanceOf(NotServerAdminError);
    expect(await status(SB)).toBe("rebuilding");
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = true WHERE id = 'ladmin'`);
  }, 60_000);

  it("no schedule becomes ready while first-run setup is open (the first schedule is empty)", async () => {
    await reset();
    const { rebuildFromLoginsBackup, resumeRebuilding } = await import("@/lib/directory/rebuild");
    const { provisionSchedule, FirstRunOpenError } = await import("@/lib/directory/provision");
    const company = (await q(`SELECT "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].companyId;
    await q(`SET session_replication_role = replica; DELETE FROM public.users WHERE id = 'ufirst'; SET session_replication_role = DEFAULT`);
    try {
      await expect(provisionSchedule({ companyId: company, name: "Early", slug: "early", creator: { loginId: "ladmin", name: "A" } }))
        .rejects.toBeInstanceOf(FirstRunOpenError);
      expect((await q(`SELECT count(*)::int n FROM yosched_dir.schedules WHERE slug = 'early'`)).rows[0].n).toBe(0);
      await expect(rebuildFromLoginsBackup(await actor(), await file())).rejects.toBeInstanceOf(FirstRunOpenError);
    } finally {
      await q(`SET session_replication_role = replica; INSERT INTO public.users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt")
        VALUES ('ufirst', 'user-1@example.com', 'First', 'hash-1', 'gadmin', true, now()); SET session_replication_role = DEFAULT`);
    }
    // After the first schedule's backup: both work.
    const r = await rebuildFromLoginsBackup(await actor(), await file());
    expect(r.unfinished).toEqual([]);
    void resumeRebuilding;
  }, 60_000);

  it("the uploaded file: a logins backup decodes; a schedule backup is refused; a format-4 file is refused before any change", async () => {
    await reset();
    const { readRebuildFile, rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    const { encodeBackup, BackupFileError } = await import("../backup/format");
    const pass = "rebuild-pass-686";
    const good = await readRebuildFile(await encodeBackup(await file(), pass, { N: 1024 }), pass, null);
    expect(good.directory!.schedules.map((s) => s.id)).toContain(SA);
    const sched = await encodeBackup({ kind: "schedule", format: 3, tables: {} }, pass, { N: 1024 });
    await expect(readRebuildFile(sched, pass, null)).rejects.toThrow(/schedule backup/);
    const old = await file();
    old.format = 4; delete old.server; delete old.companyBackup; delete old.otherServers; delete old.companyMoves; // card #796: format 9 part
    delete old.directory;
    const four = await readRebuildFile(await encodeBackup(old, pass, { N: 1024 }), pass, null);
    const before = (await q(`SELECT count(*)::int n FROM yosched_dir.schedules`)).rows[0].n;
    await expect(rebuildFromLoginsBackup(await actor(), four)).rejects.toBeInstanceOf(BackupFileError);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.schedules`)).rows[0].n).toBe(before);
  }, 60_000);

  it("card #760: Tx1 takes the first-run lock first, then the directory's tables (no schedule table first)", async () => {
    const { REBUILD_TX1_LOCKS } = await import("@/lib/directory/rebuild");
    const { FIRST_RUN_LOCK_SQL } = await import("@/lib/directory/provision");
    expect(REBUILD_TX1_LOCKS[0].sql).toBe(FIRST_RUN_LOCK_SQL);
    expect(REBUILD_TX1_LOCKS.slice(1).every((l) => l.sql.includes("yosched_dir."))).toBe(true);
  });
});

describe("card #733 slice 2: a rebuild keeps old reserved addresses, and refuses one in use", () => {
  it("a retired company address \"server\" and a retired schedule address \"schedules\" are rebuilt and forward; the next backup validates", async () => {
    await reset();
    const { rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    const f = await file();
    f.directory!.companyAddresses.push({ slug: "server", companyId: NORTH, live: false });
    f.directory!.scheduleAddresses.push({ companyId: NORTH, slug: "schedules", scheduleId: SA, live: false });
    const r = await rebuildFromLoginsBackup(await actor(), f);
    expect(r).toMatchObject({ companies: 2, schedules: 3, unfinished: [] });
    expect((await q(`SELECT slug, live FROM yosched_dir.company_addresses WHERE "companyId" = $1 ORDER BY slug`, [NORTH])).rows).toEqual([
      { slug: "north", live: true }, { slug: "north-old", live: false }, { slug: "server", live: false }]);
    expect((await q(`SELECT slug, live FROM yosched_dir.schedule_addresses WHERE "scheduleId" = $1 ORDER BY slug`, [SA])).rows).toEqual([
      { slug: "a", live: true }, { slug: "a-old", live: false }, { slug: "schedules", live: false }]);
    const { forwardTarget } = await import("@/lib/directory/addresses");
    expect(await forwardTarget("server", "a", "/staff")).toBe("/north/a/staff");
    expect(await forwardTarget("north", "schedules", "/staff")).toBe("/north/a/staff");
    const { validateDirectoryMeta } = await import("@/lib/backup/directory-meta");
    const d = asDb();
    const next = await buildDirectoryPayload(d, await dirMigrations(d), codec, meta);
    expect(() => validateDirectoryMeta(next)).not.toThrow();
  }, 60_000);

  it("a company or schedule USING a reserved address: refused before anything is written", async () => {
    await reset();
    const { rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    const count = async () => (await q(`SELECT (SELECT count(*) FROM yosched_dir.companies)::int c, (SELECT count(*) FROM yosched_dir.schedules)::int s`)).rows[0];
    const before = await count();
    const co = await file();
    co.directory!.companies.find((c) => c.id === SOUTH)!.slug = "server";
    co.directory!.companyAddresses.find((a) => a.companyId === SOUTH && a.live)!.slug = "server";
    await expect(rebuildFromLoginsBackup(await actor(), co)).rejects.toThrow(/Rename that company on the old server/);
    const sc = await file();
    sc.directory!.schedules.find((s) => s.id === SC)!.slug = "schedules";
    sc.directory!.scheduleAddresses.find((a) => a.scheduleId === SC && a.live)!.slug = "schedules";
    await expect(rebuildFromLoginsBackup(await actor(), sc)).rejects.toThrow(/Rename that schedule on the old server/);
    expect(await count()).toEqual(before);
  }, 60_000);
});
