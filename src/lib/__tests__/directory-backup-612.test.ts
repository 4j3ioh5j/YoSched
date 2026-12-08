import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import type { Db } from "../backup/engine";
import { buildDirectoryPayload, validateDirectoryPayload, restoreDirectoryFirstRun, dirMigrations } from "../backup/directory";
import { BackupFileError } from "../backup/format";

// Card #612 S2a r1 (Codex CRITICAL 2): the logins backup. Sign-in details, server administration
// and logins with no schedule access leave only in this file (server administrators only), and a
// fresh server is rebuilt from it first, then from each schedule's backup.

let db: TestPg;
const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);
const asDb = (): Db => ({
  query: async <T,>(sql: string, ...params: unknown[]) => (await db.admin.query(sql, params)).rows as T[],
  exec: async (sql: string, ...params: unknown[]) => (await db.admin.query(sql, params)).rowCount ?? 0,
});
const key = { reveal: (s: string) => s.replace(/^enc:/, ""), protect: (s: string) => `enc:${s}` };
const meta = { appVersion: "t", createdAt: "2026-12-03T00:00:00Z" };

beforeAll(async () => {
  db = await startTestPg(["public"], ["public"], async (admin) => {
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES ('uadmin', 'admin@example.com', 'Admin', 'hash-a', 'gadmin', true, now())`);
  });
  // A login with no access anywhere (detached), with two-factor sign-in.
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "totpSecret", "totpEnabled", "updatedAt") VALUES ('lfree', 'user-6@example.com', 'Free', 'hash-f', 'enc:KEY', true, now())`);
}, 180_000);
afterAll(async () => { await db?.stop(); }, 60_000);

describe("the logins backup", () => {
  it("holds every login with its sign-in details and server administration, the two-factor key readable", async () => {
    const d = asDb();
    const p = await buildDirectoryPayload(d, await dirMigrations(d), key, meta);
    expect([p.format, p.kind, p.counts.logins]).toEqual([11, "directory", 2]); // card #613 slice 3a: 11 adds the company moves; card #613 slice 2: 10 adds the other servers; card #796: 9 adds the company backup part; card #753: 8 adds the server part; card #719 2b: 7 adds the tombstones; card #719: 6 adds the deleted flags; // card #612 S4: format 4 carries the server settings and the company administrators; card #683: 5 adds names and addresses
    const free = p.tables.logins.find((l) => l.id === "lfree")!;
    expect([free.passwordHash, free.totpSecret, free.isServerAdmin]).toEqual(["hash-f", "KEY", false]);
    expect(p.tables.logins.find((l) => l.id === "uadmin")!.isServerAdmin).toBe(true);
  });

  it("is refused when it is damaged, from a newer server, repeats an email, or has no server administrator", async () => {
    const d = asDb();
    const applied = await dirMigrations(d);
    const p = await buildDirectoryPayload(d, applied, key, meta);
    expect(() => validateDirectoryPayload(p, applied)).not.toThrow();
    const bad = (over: object) => () => validateDirectoryPayload({ ...p, ...over }, applied);
    expect(bad({ kind: undefined })).toThrow(/schedule backup/);
    expect(bad({ migrations: [...applied, "29990101000000_future"] })).toThrow(/newer YoSched/);
    expect(bad({ tables: { logins: [...p.tables.logins, { ...p.tables.logins[0], id: "other" }] }, counts: { logins: 3 } })).toThrow(BackupFileError);
    expect(bad({ tables: { logins: p.tables.logins.map((l) => ({ ...l, isServerAdmin: false })) } })).toThrow(/server administrator/);
    expect(bad({ tables: { logins: [{ ...p.tables.logins[0], surprise: 1 }, p.tables.logins[1]] } })).toThrow(/doesn't know/);
  });

  it("first-run recovery: logins first, then the schedule backup links its rows and nobody is left out", async () => {
    const d = asDb();
    const p = await buildDirectoryPayload(d, await dirMigrations(d), key, meta);
    // A fresh server: no logins, and the schedule has no rows yet (built with the triggers off,
    // as a new database is: the server-administrator guard would rightly refuse emptying a live one).
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(`DELETE FROM public.users`);
    await q(`DELETE FROM yosched_dir.logins`);
    await q("COMMIT");
    await q("BEGIN");
    try { await restoreDirectoryFirstRun(d, p, key); await q("COMMIT"); } catch (e) { await q("ROLLBACK"); throw e; }
    const free = (await q(`SELECT * FROM yosched_dir.logins WHERE id = 'lfree'`)).rows[0];
    expect([free.passwordHash, free.totpSecret, free.totpEnabled]).toEqual(["hash-f", "enc:KEY", true]);
    expect((await q(`SELECT "isServerAdmin" FROM yosched_dir.logins WHERE id = 'uadmin'`)).rows[0].isServerAdmin).toBe(true);
  });

  it("first-run recovery is refused once the server has logins", async () => {
    const d = asDb();
    const p = await buildDirectoryPayload(d, await dirMigrations(d), key, meta);
    await q("BEGIN");
    try { await expect(restoreDirectoryFirstRun(d, p, key)).rejects.toThrow(/already has logins/); } finally { await q("ROLLBACK"); }
  });
});
