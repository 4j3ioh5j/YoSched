import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "../backup/engine";
import type { DirectoryPayload } from "../backup/directory";

// Card #719 slice 2b: backups around an erase. The next logins backup is valid; an older logins backup
// (made before the erase) restores without reviving anything erased; an older build's write is healed; a
// rebuild says why it skips; a schedule backup can't be restored "into" an erased schedule, but restores
// into a new one. Real Postgres (private, embedded; never live); backups in a private temp folder.

const st = vi.hoisted(() => ({ hdr: {} as Record<string, string> }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(st.hdr) }));

let pg: TestPg;
let backupDir = "";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

/** Card #753: the claims a session holds (replaceDirectory rechecks them under its locks). */
async function claims(loginId: string) {
  await q(`INSERT INTO yosched_dir.auth_state ("id", "epoch", "updatedAt") VALUES ('default', 'test-epoch', now()) ON CONFLICT ("id") DO NOTHING`);
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [loginId])).rows[0]?.sessionVersion as number | undefined;
  const ep = (await q(`SELECT "epoch" FROM yosched_dir.auth_state WHERE id = 'default'`)).rows[0]?.epoch as string | undefined;
  return { loginId, sv, ep };
}
const asDb = (): Db => ({
  query: async <T,>(sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rows as T[],
  exec: async (sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rowCount ?? 0,
});
const codec = { reveal: (s: string) => s.replace(/^enc:/, ""), protect: (s: string) => `enc:${s}` };
const ids: Record<string, string> = {};
const co: Record<string, string> = {};
let before: DirectoryPayload;
let s2Backup: unknown;

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}
const tomb = async (id: string) => (await q(`SELECT status, slug, name, "deletedAt", "deletedWithCompany", "erasedAt" FROM yosched_dir.schedules WHERE id = $1`, [id])).rows[0];
const coTomb = async (id: string) => (await q(`SELECT status, slug, name, "deletedAt", "erasedAt" FROM yosched_dir.companies WHERE id = $1`, [id])).rows[0];
async function backup(): Promise<DirectoryPayload> {
  const svc = await import("@/lib/backup/service");
  const { validateDirectoryPayload } = await import("@/lib/backup/directory");
  const p = structuredClone(await svc.directoryPayload());
  expect(() => validateDirectoryPayload(structuredClone(p), p.migrations)).not.toThrow();
  return p;
}

beforeAll(async () => {
  backupDir = mkdtempSync(path.join(tmpdir(), "yosched-719-erase-"));
  process.env.YOSCHED_BACKUP_DIR = backupDir;
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit','data:backup'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now()), ('lka', 'user-2@example.com', 'K Admin', 'hash-2', false, now())`);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
  const { createCompany, addCompanyAdmin } = await import("@/lib/directory/company-admin");
  const { provisionSchedule } = await import("@/lib/directory/provision");
  co.N = (await createCompany(await actor(), { name: "North", slug: "north" })).id;
  co.K = (await createCompany(await actor(), { name: "Kappa", slug: "kappa" })).id;
  await addCompanyAdmin(await actor(), co.K, "user-2@example.com");
  ids.S1 = (await provisionSchedule({ companyId: co.K, name: "Kappa One", slug: "k1", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  ids.S2 = (await provisionSchedule({ companyId: co.N, name: "Sierra Two", slug: "s2", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  ids.B = (await provisionSchedule({ companyId: co.N, name: "Bravo", slug: "b", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  await q(`INSERT INTO "s_${ids.S2}".users (id, name, "groupId", "loginId", "isActive", "updatedAt")
    SELECT 'ustaff', 'Staff Person', g.id, 'lka', true, now() FROM "s_${ids.S2}".groups g WHERE g.name = 'Staff'`);
  // Before the erase: a logins backup and S2's own backup.
  before = await backup();
  const svc = await import("@/lib/backup/service");
  const { runInSchedule } = await import("@/lib/schedule-context");
  s2Backup = await runInSchedule({ id: ids.S2, schemaName: `s_${ids.S2}` }, () => svc.snapshotPayload());
  // Then: S2 erased alone; Kappa (with S1) erased.
  const { deleteSchedule, deleteCompany } = await import("@/lib/directory/delete");
  const { eraseSchedule, eraseCompany } = await import("@/lib/directory/erase");
  await deleteSchedule(await actor(), { scheduleId: ids.S2, confirmName: "Sierra Two" });
  await eraseSchedule(await actor(), { scheduleId: ids.S2, confirmName: "Sierra Two" });
  await deleteCompany(await actor(), { companyId: co.K, confirmName: "Kappa" });
  await eraseCompany(await actor(), { companyId: co.K, confirmName: "Kappa" });
}, 600_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
  delete process.env.YOSCHED_BACKUP_DIR;
  rmSync(backupDir, { recursive: true, force: true });
}, 60_000);

describe("card #719 2b: backups after an erase", () => {
  it("the next logins backup builds, validates, lists the tombstones and no link or administrator of them", async () => {
    const p = await backup();
    expect(p.format).toBe(11); // card #796 (card #613 slice 2: 10 adds the other servers): 9 adds the company backup part; card #753: 8 adds the server part
    expect(p.directory!.erased!.schedules.map((s) => s.id).sort()).toEqual([ids.S1, ids.S2].sort());
    expect(p.directory!.erased!.companies.map((c) => c.id)).toEqual([co.K]);
    expect(p.schedules).not.toContain(ids.S2);
    expect(p.links!.some((l) => l.scheduleId === ids.S2 || l.scheduleId === ids.S1)).toBe(false);
    expect(p.companyAdmins!.some((a) => a.companyId === co.K)).toBe(false);
  }, 60_000);

  it("restoring the logins backup made before the erase (S2 live and renamed in it, Kappa with its administrator): nothing erased comes back", async () => {
    const { replaceDirectory } = await import("@/lib/backup/directory-restore");
    const old = structuredClone(before);
    const s2 = old.directory!.schedules.find((s) => s.id === ids.S2)!;
    s2.name = "Renamed"; s2.slug = "renamed";
    for (const a of old.directory!.scheduleAddresses) if (a.scheduleId === ids.S2) a.live = false;
    old.directory!.scheduleAddresses.push({ companyId: co.N, slug: "renamed", scheduleId: ids.S2, live: true });
    expect(old.companyAdmins!.some((a) => a.companyId === co.K)).toBe(true);
    expect(old.links!.some((l) => l.scheduleId === ids.S2)).toBe(true);
    const tombs = { s1: await tomb(ids.S1), s2: await tomb(ids.S2), k: await coTomb(co.K) };
    const ready = (await q(`SELECT id FROM yosched_dir.schedules WHERE status = 'ready' ORDER BY id`)).rows.map((r) => r.id as string);
    await q("BEGIN");
    let r: Awaited<ReturnType<typeof replaceDirectory>>;
    try {
      r = await replaceDirectory(asDb(), old, codec, { gatedIds: new Set(ready), actor: await claims("ladmin"), writeSafety: async () => "safety", meta: { appVersion: "t", createdAt: "2026-12-05T00:00:00Z" } });
      await q("COMMIT");
    } catch (e) { await q("ROLLBACK"); throw e; }
    expect(r.erasedEntities).toBe(3);
    expect(r.skippedCompanyAdmins).toBe(1);
    expect(r.skippedLinks).toBeGreaterThanOrEqual(1);
    expect(await tomb(ids.S1)).toEqual(tombs.s1);
    expect(await tomb(ids.S2)).toEqual(tombs.s2);
    expect(await coTomb(co.K)).toEqual(tombs.k);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.company_admins WHERE "companyId" = $1`, [co.K])).rows[0].n).toBe(0);
    // Reservations only grow: the file's new address of S2 is reserved for it, retired.
    expect((await q(`SELECT "scheduleId", live FROM yosched_dir.schedule_addresses WHERE "companyId" = $1 AND slug = 'renamed'`, [co.N])).rows).toEqual([{ scheduleId: ids.S2, live: false }]);
    await backup();
  }, 120_000);

  it("an older build cleared a tombstone's deletedAt: the next restore heals it, and it stays erased meanwhile", async () => {
    const { restoreDirectoryMeta } = await import("@/lib/backup/directory-meta");
    const { scheduleGoneNow, forgetScheduleList, findScheduleBySlugs } = await import("@/lib/directory/schedules");
    const erasedAt = (await tomb(ids.S2)).erasedAt;
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = NULL WHERE id = $1`, [ids.S2]);
    await q(`UPDATE yosched_dir.companies SET "deletedAt" = NULL WHERE id = $1`, [co.K]);
    forgetScheduleList();
    expect(await scheduleGoneNow(ids.S2)).toBe("erased");
    expect((await findScheduleBySlugs("north", "s2"))?.erased).toBe(true);
    const p = await backup(); // the producer reads deletedAt as erasedAt meanwhile
    await q("BEGIN");
    try { await restoreDirectoryMeta(asDb(), p); await q("COMMIT"); } catch (e) { await q("ROLLBACK"); throw e; }
    expect((await tomb(ids.S2)).deletedAt).toEqual(erasedAt);
    expect((await coTomb(co.K)).deletedAt).toEqual((await coTomb(co.K)).erasedAt);
  }, 60_000);

  it("a rebuild from the older file skips what was erased here, and says so", async () => {
    const { rebuildFromLoginsBackup, ERASED_HERE } = await import("@/lib/directory/rebuild");
    const r = await rebuildFromLoginsBackup(await actor(), structuredClone(before));
    const why = new Map(r.skipped.map((x) => [x.id, x.reason]));
    expect(why.get(ids.S2)).toBe(ERASED_HERE);
    expect(why.get(co.K)).toBe(ERASED_HERE);
    expect(why.get(ids.S1)).toBe(ERASED_HERE);
    expect(r.schedules).toBe(0);
    expect((await tomb(ids.S2)).status).toBe("erased");
    expect((await q(`SELECT to_regnamespace($1) IS NULL AS gone`, [`s_${ids.S2}`])).rows[0].gone).toBe(true);
  }, 120_000);

  it("a schedule backup can't be restored at the erased address (410); the same file restores into a new schedule", async () => {
    const svc = await import("@/lib/backup/service");
    const { exclusiveRoute } = await import("@/lib/write-gate");
    const { runInSchedule } = await import("@/lib/schedule-context");
    const { provisionSchedule } = await import("@/lib/directory/provision");
    try {
      st.hdr = { "x-yosched-schedule": "north/s2" };
      await expect(svc.restoreBackup(Buffer.alloc(0), "a long enough passphrase", "replace", null, s2Backup)).rejects.toMatchObject({ status: 410 });
      const res = await exclusiveRoute(async () => { await svc.restoreBackup(Buffer.alloc(0), "a long enough passphrase", "replace", null, s2Backup); return new Response("ok"); })();
      expect(res.status).toBe(410);
      expect(await res.json()).toEqual({ error: "This schedule was erased for good. It can't be restored." });
    } finally { st.hdr = {}; }
    const n = (await provisionSchedule({ companyId: co.N, name: "New Home", slug: "new-home", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
    await runInSchedule({ id: n, schemaName: `s_${n}` }, () => svc.restoreBackup(Buffer.alloc(0), "a long enough passphrase", "replace", null, s2Backup));
    expect((await q(`SELECT name FROM "s_${n}".users WHERE id = 'ustaff'`)).rows).toEqual([{ name: "Staff Person" }]);
  }, 120_000);
});
