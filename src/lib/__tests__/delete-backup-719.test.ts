import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "../backup/engine";
import { buildDirectoryPayload, dirMigrations, validateDirectoryPayload, type DirectoryPayload } from "../backup/directory";
import { restoreDirectoryMeta } from "../backup/directory-meta";
import { BackupFileError } from "../backup/format";

// Card #719 slice 2a: the logins backup carries which companies and schedules are deleted (format 6).
// A restore sets them, except on the first schedule and its company (never deleted); an older file
// (format 5) means "not deleted"; a rebuild recreates deleted ones as deleted. Real Postgres; never live.

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const asDb = (): Db => ({
  query: async <T,>(sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rows as T[],
  exec: async (sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rowCount ?? 0,
});
const codec = { reveal: (s: string) => s.replace(/^enc:/, ""), protect: (s: string) => `enc:${s}` };
const meta = { appVersion: "t", createdAt: "2026-12-05T00:00:00Z" };
const MAIN = "smain0000000000000000000";
const MAIN_CO = "cmain0000000000000000000";
const EAST = "ceast000000000000000000e";
const WEST = "cwest000000000000000000w";
const E1 = "se10000000000000000000e1";
const W1 = "sw10000000000000000000w1";
const W2 = "sw20000000000000000000w2";

async function file(): Promise<DirectoryPayload> {
  const d = asDb();
  return structuredClone(await buildDirectoryPayload(d, await dirMigrations(d), codec, meta));
}
async function restoreMeta(p: DirectoryPayload) {
  await q("BEGIN");
  try { const r = await restoreDirectoryMeta(asDb(), p); await q("COMMIT"); return r; } catch (e) { await q("ROLLBACK"); throw e; }
}
const flags = async () => ({
  companies: (await q(`SELECT id, "deletedAt" FROM yosched_dir.companies ORDER BY id`)).rows.map((r) => [r.id, r.deletedAt ? r.deletedAt.toISOString() : null]),
  schedules: (await q(`SELECT id, "deletedAt", "deletedWithCompany" FROM yosched_dir.schedules ORDER BY id`)).rows.map((r) => [r.id, r.deletedAt ? r.deletedAt.toISOString() : null, r.deletedWithCompany]),
});
const clearFlags = async () => {
  await q(`UPDATE yosched_dir.schedules SET "deletedAt" = NULL, "deletedWithCompany" = false`);
  await q(`UPDATE yosched_dir.companies SET "deletedAt" = NULL`);
};

beforeAll(async () => {
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES ('ladmin', 'user-1@example.com', 'Server Admin', true, now())`);
  // Two companies with directory rows only (no storage areas: the meta restore never reads them).
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ($1, 'east', 'East', 'active', now()), ($2, 'west', 'West', 'active', now())`, [EAST, WEST]);
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES
    ($1, $4, 'e1', 'E One', 's_' || $1, 'ready', now()), ($2, $5, 'w1', 'W One', 's_' || $2, 'ready', now()), ($3, $5, 'w2', 'W Two', 's_' || $3, 'ready', now())`,
    [E1, W1, W2, EAST, WEST]);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

describe("card #719: the logins backup carries the deleted flags", () => {
  it("format 6: a round trip puts every flag back (a company with the schedules deleted with it, one deleted on its own)", async () => {
    await clearFlags();
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = '2026-12-01T10:00:00Z' WHERE id = $1`, [W2]);
    await q(`UPDATE yosched_dir.companies SET "deletedAt" = '2026-12-02T10:00:00Z' WHERE id = $1`, [EAST]);
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = '2026-12-02T10:00:00Z', "deletedWithCompany" = true WHERE id = $1`, [E1]);
    const before = await flags();
    const p = await file();
    expect(p.format).toBe(11); // card #796 (card #613 slice 2: 10 adds the other servers): 9 adds the company backup part; card #753: 8 adds the server part; card #719 2b: 7 adds the tombstones
    expect(p.directory!.companies.find((c) => c.id === EAST)).toEqual({ id: EAST, slug: "east", name: "East", deletedAt: "2026-12-02T10:00:00.000Z" });
    expect(p.directory!.schedules.find((s) => s.id === E1)).toMatchObject({ deletedAt: "2026-12-02T10:00:00.000Z", deletedWithCompany: true });
    expect(p.directory!.schedules.find((s) => s.id === W1)).toMatchObject({ deletedAt: null, deletedWithCompany: false });
    expect(() => validateDirectoryPayload(structuredClone(p), p.migrations)).not.toThrow();
    // A build before card #719 refuses this file (its format check), so a code-only rollback can't ignore the flags.
    const oldBuildAccepts = (x: DirectoryPayload) => x.format === 2 || x.format === 3 || x.format === 4 || x.format === 5;
    expect(oldBuildAccepts(p)).toBe(false);
    await clearFlags();
    await restoreMeta(p);
    expect(await flags()).toEqual(before);
  }, 60_000);

  it("an older file (format 5) means nothing is deleted", async () => {
    const p = await file();
    const old = structuredClone(p);
    old.format = 5; delete old.server; delete old.companyBackup; delete old.otherServers; delete old.companyMoves;
    delete old.directory!.erased; // card #719 2b
    for (const c of old.directory!.companies) delete (c as { deletedAt?: unknown }).deletedAt;
    for (const s of old.directory!.schedules) { delete (s as { deletedAt?: unknown }).deletedAt; delete (s as { deletedWithCompany?: unknown }).deletedWithCompany; }
    expect(() => validateDirectoryPayload(structuredClone(old), old.migrations)).not.toThrow();
    await restoreMeta(old);
    const f = await flags();
    expect(f.companies.every(([, d]) => d === null)).toBe(true);
    expect(f.schedules.every(([, d, w]) => d === null && w === false)).toBe(true);
  }, 60_000);

  it("the first schedule's and its company's flags in a file are ignored (they are never deleted)", async () => {
    await clearFlags();
    const p = await file();
    p.directory!.schedules.find((s) => s.id === MAIN)!.deletedAt = "2026-12-01T00:00:00.000Z";
    p.directory!.companies.find((c) => c.id === MAIN_CO)!.deletedAt = "2026-12-01T00:00:00.000Z";
    p.directory!.schedules.find((s) => s.id === MAIN)!.deletedWithCompany = true;
    expect(() => validateDirectoryPayload(structuredClone(p), p.migrations)).not.toThrow();
    await restoreMeta(p);
    expect((await q(`SELECT "deletedAt", "deletedWithCompany" FROM yosched_dir.schedules WHERE id = $1`, [MAIN])).rows[0]).toEqual({ deletedAt: null, deletedWithCompany: false });
    expect((await q(`SELECT "deletedAt" FROM yosched_dir.companies WHERE id = $1`, [MAIN_CO])).rows[0]).toEqual({ deletedAt: null });
  }, 60_000);

  it("a damaged or inconsistent file is refused before anything changes", async () => {
    await clearFlags();
    const good = await file();
    const bad = (f: (p: DirectoryPayload) => void) => { const p = structuredClone(good); f(p); return () => validateDirectoryPayload(p, p.migrations); };
    expect(bad((p) => { delete (p.directory!.companies[0] as { deletedAt?: unknown }).deletedAt; })).toThrow(BackupFileError);
    expect(bad((p) => { delete (p.directory!.schedules[0] as { deletedWithCompany?: unknown }).deletedWithCompany; })).toThrow(BackupFileError);
    expect(bad((p) => { p.directory!.schedules[0].deletedAt = "yesterday"; })).toThrow(BackupFileError);
    expect(bad((p) => { (p.directory!.schedules[0] as { deletedWithCompany: unknown }).deletedWithCompany = "yes"; })).toThrow(BackupFileError);
    // Deleted with its company, but the company isn't deleted (or the schedule isn't).
    expect(bad((p) => { const s = p.directory!.schedules.find((x) => x.id === W1)!; s.deletedAt = "2026-12-01T00:00:00.000Z"; s.deletedWithCompany = true; })).toThrow(BackupFileError);
    expect(bad((p) => { p.directory!.companies.find((x) => x.id === WEST)!.deletedAt = "2026-12-01T00:00:00.000Z"; p.directory!.schedules.find((x) => x.id === W1)!.deletedWithCompany = true; })).toThrow(BackupFileError);
    // Format 5 must not carry them.
    expect(bad((p) => { p.format = 5; delete p.server; delete p.companyBackup; delete p.otherServers; delete p.companyMoves; })).toThrow(BackupFileError);
  }, 60_000);

  // Codex r1 (#4690): a file older than a schedule. The restore merges the file's flags with schedules the
  // file doesn't name; the merged state must stay one a backup accepts, and a schedule stays deleted.
  const withoutW2 = (p: DirectoryPayload) => {
    p.directory!.schedules = p.directory!.schedules.filter((s) => s.id !== W2);
    p.directory!.scheduleAddresses = p.directory!.scheduleAddresses.filter((a) => a.scheduleId !== W2);
    return p;
  };
  it("restoring a file that predates a schedule, made before its company was deleted: the newer schedule stays deleted, and the next backup is valid", async () => {
    await clearFlags();
    const old = withoutW2(await file()); // West active, W2 not in the file
    expect(() => validateDirectoryPayload(structuredClone(old), old.migrations)).not.toThrow();
    // West is deleted afterwards, with W1 and W2.
    await q(`UPDATE yosched_dir.companies SET "deletedAt" = '2026-12-03T10:00:00Z' WHERE id = $1`, [WEST]);
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = '2026-12-03T10:00:00Z', "deletedWithCompany" = true WHERE id = ANY($1)`, [[W1, W2]]);
    await restoreMeta(old);
    const row = (await q(`SELECT "deletedAt", "deletedWithCompany" FROM yosched_dir.schedules WHERE id = $1`, [W2])).rows[0];
    expect(row.deletedAt?.toISOString()).toBe("2026-12-03T10:00:00.000Z"); // still deleted, now on its own
    expect(row.deletedWithCompany).toBe(false);
    expect((await q(`SELECT "deletedAt" FROM yosched_dir.companies WHERE id = $1`, [WEST])).rows[0].deletedAt).toBeNull();
    const next = await file();
    expect(() => validateDirectoryPayload(structuredClone(next), next.migrations)).not.toThrow();
  }, 60_000);

  it("restoring a file whose company is deleted, over a newer schedule of it that isn't: the schedule is deleted with it, and the next backup is valid", async () => {
    await clearFlags();
    await q(`UPDATE yosched_dir.companies SET "deletedAt" = '2026-12-04T10:00:00Z' WHERE id = $1`, [WEST]);
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = '2026-12-04T10:00:00Z', "deletedWithCompany" = true WHERE id = $1`, [W1]);
    const old = withoutW2(await file()); // West deleted with W1; W2 not in the file
    await clearFlags(); // here: everything active (W2 among them)
    await restoreMeta(old);
    const row = (await q(`SELECT "deletedAt", "deletedWithCompany" FROM yosched_dir.schedules WHERE id = $1`, [W2])).rows[0];
    expect(row.deletedAt?.toISOString()).toBe("2026-12-04T10:00:00.000Z");
    expect(row.deletedWithCompany).toBe(true); // the company's Restore brings it back with W1
    const next = await file();
    expect(() => validateDirectoryPayload(structuredClone(next), next.migrations)).not.toThrow();
  }, 60_000);
});

describe("card #719: a rebuild recreates deleted companies and schedules as deleted", () => {
  it("same flags as the file; their storage areas are made and ready", async () => {
    await clearFlags();
    const { rebuildFromLoginsBackup } = await import("@/lib/directory/rebuild");
    const { getDirEpoch } = await import("@/lib/directory/logins");
    const p = await file();
    const NC = "cnew0000000000000000000nc";
    const N1 = "sn10000000000000000000n1";
    const N2 = "sn20000000000000000000n2";
    const L1 = "sl10000000000000000000l1";
    const LC = "clive000000000000000000l";
    const m = p.directory!;
    m.companies.push({ id: NC, slug: "gone", name: "Gone", deletedAt: "2026-11-30T00:00:00.000Z" }, { id: LC, slug: "kept", name: "Kept", deletedAt: null });
    m.companyAddresses.push({ slug: "gone", companyId: NC, live: true }, { slug: "kept", companyId: LC, live: true });
    m.schedules.push(
      { id: N1, companyId: NC, slug: "n1", name: "N One", schemaName: `s_${N1}`, deletedAt: "2026-11-30T00:00:00.000Z", deletedWithCompany: true },
      { id: N2, companyId: NC, slug: "n2", name: "N Two", schemaName: `s_${N2}`, deletedAt: "2026-11-29T00:00:00.000Z", deletedWithCompany: false },
      { id: L1, companyId: LC, slug: "l1", name: "L One", schemaName: `s_${L1}`, deletedAt: "2026-11-28T00:00:00.000Z", deletedWithCompany: false });
    m.scheduleAddresses.push(
      { companyId: NC, slug: "n1", scheduleId: N1, live: true }, { companyId: NC, slug: "n2", scheduleId: N2, live: true },
      { companyId: LC, slug: "l1", scheduleId: L1, live: true });
    const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = 'ladmin'`)).rows[0].sessionVersion as number;
    const r = await rebuildFromLoginsBackup({ loginId: "ladmin", sv, ep: await getDirEpoch() }, p);
    expect(r).toMatchObject({ companies: 2, schedules: 3, unfinished: [] });
    const f = await flags();
    expect(f.companies.filter(([id]) => id === NC || id === LC)).toEqual([[LC, null], [NC, "2026-11-30T00:00:00.000Z"]]);
    expect(f.schedules.filter(([id]) => [N1, N2, L1].includes(id as string))).toEqual([
      [L1, "2026-11-28T00:00:00.000Z", false], [N1, "2026-11-30T00:00:00.000Z", true], [N2, "2026-11-29T00:00:00.000Z", false]]);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.schedules WHERE id = ANY($1) AND status = 'ready'`, [[N1, N2, L1]])).rows[0].n).toBe(3);
  }, 120_000);
});
