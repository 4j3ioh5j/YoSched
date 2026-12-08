import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "../backup/engine";
import type { DirectoryPayload } from "../backup/directory";

// Card #719 slice 2b, r2 (Codex r1 CRITICAL): tombstones ride the logins backup (format 7), so a server
// rebuilt from it keeps the erased companies' and schedules' addresses reserved. Two private embedded
// Postgres servers, one after the other (never the live database): the old server, where things are
// erased, and a fresh one recovered from its logins backup.

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const asDb = (): Db => ({
  query: async <T,>(sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rows as T[],
  exec: async (sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rowCount ?? 0,
});
const MAIN = "smain0000000000000000000";
const PASS = "a long enough passphrase";
const ids: Record<string, string> = {};
const co: Record<string, string> = {};
let logins: DirectoryPayload;
let firstSchedule: unknown;

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}
const row = async (id: string) => (await q(`SELECT status, slug, name, "schemaName", "deletedAt", "deletedWithCompany", "erasedAt" FROM yosched_dir.schedules WHERE id = $1`, [id])).rows[0];
const coRow = async (id: string) => (await q(`SELECT status, slug, "deletedAt", "erasedAt" FROM yosched_dir.companies WHERE id = $1`, [id])).rows[0];
const schemaThere = async (id: string) => (await q(`SELECT to_regnamespace($1) IS NOT NULL AS t`, [`s_${id}`])).rows[0].t as boolean;
async function nextBackupValid(): Promise<DirectoryPayload> {
  const svc = await import("@/lib/backup/service");
  const { validateDirectoryPayload } = await import("@/lib/backup/directory");
  const p = await svc.directoryPayload();
  expect(p.format).toBe(11); // card #796 (card #613 slice 2: 10 adds the other servers): 9 adds the company backup part; card #753: 8 adds the server part
  expect(() => validateDirectoryPayload(structuredClone(p), p.migrations)).not.toThrow();
  return structuredClone(p);
}
async function restoreMeta(p: DirectoryPayload) {
  const { restoreDirectoryMeta, lockDirectoryMeta, lockAddresses } = await import("@/lib/backup/directory-meta");
  const { validateDirectoryPayload } = await import("@/lib/backup/directory");
  validateDirectoryPayload(structuredClone(p), p.migrations);
  await q("BEGIN");
  try {
    await lockDirectoryMeta(asDb()); await lockAddresses(asDb());
    const r = await restoreDirectoryMeta(asDb(), p);
    await q("COMMIT");
    return r;
  } catch (e) { await q("ROLLBACK"); throw e; }
}
const dirState = async () => (await q(`SELECT
    (SELECT json_agg(x ORDER BY x.id) FROM (SELECT id, slug, name, status, "deletedAt", "deletedWithCompany", "erasedAt" FROM yosched_dir.schedules) x)::text AS s,
    (SELECT json_agg(x ORDER BY x.id) FROM (SELECT id, slug, name, status, "deletedAt", "erasedAt" FROM yosched_dir.companies) x)::text AS c,
    (SELECT json_agg(x ORDER BY x."companyId", x.slug) FROM (SELECT "companyId", slug, "scheduleId", live FROM yosched_dir.schedule_addresses) x)::text AS sa,
    (SELECT json_agg(x ORDER BY x.slug) FROM (SELECT slug, "companyId", live FROM yosched_dir.company_addresses) x)::text AS ca`)).rows[0];
async function stopServer() {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  const { forgetScheduleList } = await import("@/lib/directory/schedules");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
  forgetScheduleList();
}

beforeAll(async () => {
  // The old server.
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit','data:backup'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now())`);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
  const { createCompany } = await import("@/lib/directory/company-admin");
  const { provisionSchedule } = await import("@/lib/directory/provision");
  const make = async (k: string, c: string, name: string, slug: string) => {
    ids[k] = (await provisionSchedule({ companyId: co[c], name, slug, creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  };
  co.N = (await createCompany(await actor(), { name: "North", slug: "north" })).id;
  co.C = (await createCompany(await actor(), { name: "Closed", slug: "closed" })).id;
  co.PC = (await createCompany(await actor(), { name: "Partial", slug: "partial" })).id;
  await make("S", "N", "Sierra", "s");
  await make("K", "N", "Kilo", "k"); // stays live
  await make("CS", "C", "Closed One", "c1");
  await make("P1", "PC", "Partial One", "p1");
  await make("P2", "PC", "Partial Two", "p2");
  const { renameSchedule, renameCompany } = await import("@/lib/directory/rename");
  await renameSchedule(await actor(), { scheduleId: ids.S, name: "Sierra", slug: "sierra" }); // "s" retired
  await renameCompany(await actor(), { companyId: co.C, name: "Closed", slug: "closed-co" }); // "closed" retired
}, 600_000);
afterAll(async () => { await stopServer(); }, 60_000);

describe("F1: a fresh server recovered from a format-7 logins backup keeps every erased address reserved", () => {
  it("erase on the old server; the logins backup lists the tombstones", async () => {
    const { deleteSchedule, deleteCompany } = await import("@/lib/directory/delete");
    const { eraseSchedule, eraseCompany } = await import("@/lib/directory/erase");
    const svc = await import("@/lib/backup/service");
    const { runInSchedule } = await import("@/lib/schedule-context");
    await deleteSchedule(await actor(), { scheduleId: ids.S, confirmName: "Sierra" });
    await eraseSchedule(await actor(), { scheduleId: ids.S, confirmName: "Sierra" });
    await deleteCompany(await actor(), { companyId: co.C, confirmName: "Closed" });
    await eraseCompany(await actor(), { companyId: co.C, confirmName: "Closed" });
    logins = await nextBackupValid();
    const e = logins.directory!.erased!;
    expect(e.companies.map((c) => [c.id, c.slug])).toEqual([[co.C, "closed-co"]]);
    expect(e.schedules.map((s) => s.id).sort()).toEqual([ids.CS, ids.S].sort());
    expect(e.companyAddresses.filter((a) => a.companyId === co.C).map((a) => a.slug).sort()).toEqual(["closed", "closed-co"]);
    expect(e.scheduleAddresses.filter((a) => a.scheduleId === ids.S).map((a) => a.slug).sort()).toEqual(["s", "sierra"]);
    expect(logins.directory!.schedules.map((s) => s.id)).not.toContain(ids.S);
    expect(logins.directory!.companies.map((c) => c.id)).not.toContain(co.C);
    firstSchedule = await runInSchedule({ id: MAIN, schemaName: "public" }, () => svc.snapshotPayload());
  }, 120_000);

  it("on a second, empty server: first-run restore, the first schedule, rebuild; the tombstones are back, with no storage area", async () => {
    await stopServer();
    pg = await startTestPg(["public"], ["public"]); // empty: no logins, no users
    await q(`SET search_path = public`);
    const svc = await import("@/lib/backup/service");
    const { encodeBackup } = await import("@/lib/backup/format");
    const { runInSchedule } = await import("@/lib/schedule-context");
    const { forgetScheduleList } = await import("@/lib/directory/schedules");
    const r1 = await svc.restoreFirstRun(await encodeBackup(logins, PASS), PASS, null);
    expect(r1.kind).toBe("directory");
    // North isn't here yet: Closed's tombstone (and its schedule's) come back now, Sierra's with North.
    expect((await coRow(co.C))?.status).toBe("erased");
    expect((await row(ids.CS))?.status).toBe("erased");
    expect(r1.counts).toMatchObject({ reserved: 2 });
    await runInSchedule({ id: MAIN, schemaName: "public" }, () => svc.restoreBackup(Buffer.alloc(0), "", "initial", null, firstSchedule));
    forgetScheduleList();
    const { rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    const r = await rebuildFromLoginsBackup(await actor(), logins);
    expect(r).toMatchObject({ reserved: 1, unfinished: [] });
    expect(r.done).toEqual(expect.arrayContaining([ids.K, ids.P1, ids.P2]));
    expect(r.done).not.toContain(ids.S);
    for (const id of [ids.S, ids.CS]) {
      expect((await row(id)).status).toBe("erased");
      expect((await row(id)).erasedAt).toBeInstanceOf(Date);
      expect(await schemaThere(id)).toBe(false);
    }
    expect((await q(`SELECT slug FROM yosched_dir.schedule_addresses WHERE "scheduleId" = $1 ORDER BY slug`, [ids.S])).rows.map((x) => x.slug)).toEqual(["s", "sierra"]);
    expect((await q(`SELECT slug FROM yosched_dir.company_addresses WHERE "companyId" = $1 ORDER BY slug`, [co.C])).rows.map((x) => x.slug)).toEqual(["closed", "closed-co"]);
  }, 300_000);

  it("nothing new takes those addresses; old tabs there say erased", async () => {
    const { provisionSchedule, SlugTakenError } = await import("@/lib/directory/provision");
    const { renameSchedule, renameCompany } = await import("@/lib/directory/rename");
    const { createCompany, CompanySlugTakenError } = await import("@/lib/directory/company-admin");
    const { deletedAddress } = await import("@/lib/directory/addresses");
    for (const slug of ["sierra", "s"]) {
      await expect(provisionSchedule({ companyId: co.N, name: "New", slug, creator: { loginId: "ladmin", name: "Server Admin" } })).rejects.toBeInstanceOf(SlugTakenError);
      await expect(renameSchedule(await actor(), { scheduleId: ids.K, name: "Kilo", slug })).rejects.toBeInstanceOf(SlugTakenError);
      expect(await deletedAddress("north", slug)).toBe("erased");
    }
    for (const slug of ["closed", "closed-co"]) {
      await expect(createCompany(await actor(), { name: "New", slug })).rejects.toBeInstanceOf(CompanySlugTakenError);
      await expect(renameCompany(await actor(), { companyId: co.N, name: "North", slug })).rejects.toBeInstanceOf(CompanySlugTakenError);
    }
    const next = await nextBackupValid();
    expect(next.directory!.erased).toEqual(logins.directory!.erased);
  }, 120_000);
});

describe("F2: the validator refuses a damaged or inconsistent tombstone list", () => {
  it("each rule", async () => {
    const { validateDirectoryPayload } = await import("@/lib/backup/directory");
    const { BackupFileError } = await import("@/lib/backup/format");
    const good = await nextBackupValid();
    const bad = (f: (p: DirectoryPayload) => void) => { const p = structuredClone(good); f(p); return () => validateDirectoryPayload(p, p.migrations); };
    const e = (p: DirectoryPayload) => p.directory!.erased!;
    const S = ids.S;
    const cases: [string, (p: DirectoryPayload) => void][] = [
      ["an erased id also live", (p) => { const s = p.directory!.schedules.find((x) => x.id === ids.K)!; e(p).schedules.push({ id: s.id, companyId: s.companyId, slug: "zz", name: "Z", deletedAt: "2026-12-01T00:00:00.000Z", deletedWithCompany: false, erasedAt: "2026-12-02T00:00:00.000Z" }); e(p).scheduleAddresses.push({ companyId: s.companyId, slug: "zz", scheduleId: s.id }); }],
      ["an erased address owned by a live schedule", (p) => { e(p).scheduleAddresses.push({ companyId: co.N, slug: "zz", scheduleId: ids.K }); }],
      ["an erased address that is also a live one", (p) => { e(p).scheduleAddresses.push({ companyId: co.N, slug: "k", scheduleId: S }); }],
      ["an erased schedule under a missing company", (p) => { e(p).schedules.find((x) => x.id === S)!.companyId = "cnowhere000000000000000x"; e(p).scheduleAddresses.filter((a) => a.scheduleId === S).forEach((a) => { a.companyId = "cnowhere000000000000000x"; }); }],
      ["a live schedule under an erased company", (p) => { const s = p.directory!.schedules.find((x) => x.id === ids.K)!; s.companyId = co.C; p.directory!.scheduleAddresses.filter((a) => a.scheduleId === ids.K).forEach((a) => { a.companyId = co.C; }); }],
      ["administrators of an erased company", (p) => { p.companyAdmins!.push({ companyId: co.C, companySlug: "closed-co", loginId: "ladmin" }); }],
      ["the first schedule erased", (p) => { e(p).schedules.find((x) => x.id === S)!.id = MAIN; e(p).scheduleAddresses.filter((a) => a.scheduleId === S).forEach((a) => { a.scheduleId = MAIN; }); }],
      ["an erased schedule without erasedAt", (p) => { (e(p).schedules.find((x) => x.id === S) as { erasedAt: unknown }).erasedAt = null; }],
      ["an erased schedule without deletedAt", (p) => { (e(p).schedules.find((x) => x.id === S) as { deletedAt: unknown }).deletedAt = null; }],
      ["an erased slug not among its addresses", (p) => { e(p).schedules.find((x) => x.id === S)!.slug = "elsewhere"; }],
      ["an extra key", (p) => { (e(p).companies[0] as Record<string, unknown>).schemaName = "s_x"; }],
      ["format 6 carrying erased", (p) => { p.format = 6; delete p.server; delete p.companyBackup; delete p.otherServers; delete p.companyMoves; }],
      ["format 7 without it", (p) => { delete p.directory!.erased; }],
    ];
    for (const [what, f] of cases) expect(bad(f), what).toThrow(BackupFileError);
    // 0.680.0's format check (src/lib/backup/directory.ts:115 at a1349ab), verbatim: after a code-only rollback a
    // format-7 file is refused whole, so that build can never restore the tombstones' companies' administrators.
    const accepted0680 = (x: { format: number }) => !(x.format !== 2 && x.format !== 3 && x.format !== 4 && x.format !== 5 && x.format !== 6);
    expect(accepted0680(good)).toBe(false);
    // An erased schedule under a live company is fine; so is one deleted with a company that came back.
    expect(bad((p) => { e(p).schedules.find((x) => x.id === S)!.deletedWithCompany = true; })).not.toThrow();
  }, 60_000);
});

describe("F3, F4: a restore here merges the tombstones", () => {
  it("absent here: inserted and counted; its address taken here: skipped and counted; live here: kept live, its free old addresses added; twice: no change", async () => {
    const base = await nextBackupValid();
    const p = structuredClone(base);
    const T1 = "st10000000000000000000t1", T2 = "st20000000000000000000t2";
    const e = p.directory!.erased!;
    const when = { deletedAt: "2026-12-01T00:00:00.000Z", erasedAt: "2026-12-02T00:00:00.000Z" };
    e.schedules.push({ id: T1, companyId: co.N, slug: "t1", name: "T One", deletedWithCompany: false, ...when }, { id: T2, companyId: co.N, slug: "t2", name: "T Two", deletedWithCompany: false, ...when });
    e.scheduleAddresses.push({ companyId: co.N, slug: "t1", scheduleId: T1 }, { companyId: co.N, slug: "t1-old", scheduleId: T1 }, { companyId: co.N, slug: "t2", scheduleId: T2 });
    // K is erased in this file (an older copy of this server), but live here; one alias is free here, one isn't.
    const k = p.directory!.schedules.find((x) => x.id === ids.K)!;
    p.directory!.schedules = p.directory!.schedules.filter((x) => x.id !== ids.K);
    p.directory!.scheduleAddresses = p.directory!.scheduleAddresses.filter((a) => a.scheduleId !== ids.K);
    p.schedules = p.schedules!.filter((x) => x !== ids.K);
    p.links = p.links!.filter((l) => l.scheduleId !== ids.K);
    p.counts.links = p.links.length;
    e.schedules.push({ id: ids.K, companyId: co.N, slug: k.slug, name: k.name, deletedWithCompany: false, ...when });
    e.scheduleAddresses.push({ companyId: co.N, slug: k.slug, scheduleId: ids.K }, { companyId: co.N, slug: "k-alias", scheduleId: ids.K }, { companyId: co.N, slug: "taken-alias", scheduleId: ids.K });
    // Here, t2 and taken-alias belong to another schedule (made after the file).
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ('shere00000000000000000hh', $1, 't2', 'Here', 's_shere00000000000000000hh', 'provisioning', now())`, [co.N]);
    await q(`INSERT INTO yosched_dir.schedule_addresses ("companyId", slug, "scheduleId", live) VALUES ($1, 'taken-alias', 'shere00000000000000000hh', false)`, [co.N]);
    const r = await restoreMeta(p);
    expect(r).toMatchObject({ reserved: 1, erasedInFileKeptHere: 1, skippedEntities: 1, skippedAddresses: 1 });
    expect(await row(T1)).toMatchObject({ status: "erased", schemaName: `s_${T1}` });
    expect(await schemaThere(T1)).toBe(false);
    expect((await q(`SELECT slug, live FROM yosched_dir.schedule_addresses WHERE "scheduleId" = $1 ORDER BY slug`, [T1])).rows).toEqual([{ slug: "t1", live: true }, { slug: "t1-old", live: false }]);
    expect(await row(T2)).toBeUndefined();
    expect((await row(ids.K)).status).toBe("ready");
    expect(await schemaThere(ids.K)).toBe(true);
    expect((await q(`SELECT "scheduleId", live FROM yosched_dir.schedule_addresses WHERE "companyId" = $1 AND slug = 'k-alias'`, [co.N])).rows).toEqual([{ scheduleId: ids.K, live: false }]);
    expect((await q(`SELECT "scheduleId" FROM yosched_dir.schedule_addresses WHERE "companyId" = $1 AND slug = 'taken-alias'`, [co.N])).rows).toEqual([{ scheduleId: "shere00000000000000000hh" }]);
    const before = await dirState();
    const again = await restoreMeta(p);
    expect(again).toMatchObject({ reserved: 0 });
    expect(await dirState()).toEqual(before);
    await q(`DELETE FROM yosched_dir.schedules WHERE id = 'shere00000000000000000hh'`);
    await nextBackupValid();
  }, 120_000);

  it("F4: the database refuses an inserted tombstone without erasedAt, or for the first schedule", async () => {
    await expect(q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "deletedAt", "updatedAt") VALUES ('sf40000000000000000000f4', $1, 'f4', 'F4', 's_sf40000000000000000000f4', 'erased', now(), now())`, [co.N]))
      .rejects.toMatchObject({ code: "P0720" });
    await expect(q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "deletedAt", "erasedAt", "updatedAt") VALUES ('sf40000000000000000000f4', $1, 'f4', 'F4', 'public', 'erased', now(), now(), now())`, [co.N]))
      .rejects.toMatchObject({ code: "P0720" });
    await expect(q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "deletedAt", "updatedAt") VALUES ('cf40000000000000000000f4', 'f4', 'F4', 'erased', now(), now())`))
      .rejects.toMatchObject({ code: "P0720" });
  }, 60_000);
});

describe("F5: a company erase that stopped part way, then the company's Restore and a logins restore", () => {
  it("the erased child stays erased with its flags; the normalization leaves it; the next backup validates", async () => {
    const { deleteCompany, restoreCompany } = await import("@/lib/directory/delete");
    const { eraseCompany } = await import("@/lib/directory/erase");
    await deleteCompany(await actor(), { companyId: co.PC, confirmName: "Partial" });
    await expect(eraseCompany(await actor(), { companyId: co.PC, confirmName: "Partial" }, { afterSchedule: async () => { throw new Error("stop"); } }))
      .rejects.toMatchObject({ status: 503 });
    const [first, second] = [ids.P1, ids.P2].sort();
    const tomb = await row(first);
    expect(tomb).toMatchObject({ status: "erased", deletedWithCompany: true });
    await restoreCompany(await actor(), { companyId: co.PC });
    expect(await row(first)).toEqual(tomb);
    expect(await row(second)).toMatchObject({ status: "ready", deletedAt: null, deletedWithCompany: false });
    const p = await nextBackupValid(); // the company isn't deleted in it
    expect(p.directory!.companies.find((c) => c.id === co.PC)?.deletedAt).toBeNull();
    await restoreMeta(p);
    expect(await row(first)).toEqual(tomb);
    // An older build cleared the tombstone's deletedAt: the restore heals it (erased means deleted).
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = NULL WHERE id = $1`, [first]);
    await restoreMeta(p);
    expect((await row(first)).deletedAt).toEqual(tomb.erasedAt);
    await nextBackupValid();
  }, 120_000);
});
