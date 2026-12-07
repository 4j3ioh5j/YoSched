import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import { readCatalog, appliedMigrations, buildPayload, replaceAll, type Db } from "../backup/engine";
import { validatePayload } from "../backup/tables";
import { BackupFileError } from "../backup/format";
import { linkedLogins, reconcileLogins } from "../backup/logins-restore";
import type { BackupPayload } from "../backup/tables";

// Card #612 S2: a schedule restore never overwrites the directory's sign-in details. The real
// backup engine runs against a private Postgres, with the real migrations' triggers in place.

let db: TestPg;
const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);
// A fresh server's empty directory, made with the triggers off (the server-administrator guard
// rightly refuses emptying a live one).
const emptyDirectory = async () => {
  await q("BEGIN");
  await q("SET LOCAL session_replication_role = replica");
  await q(`DELETE FROM yosched_dir.logins`);
  await q("COMMIT");
};
const asDb = (): Db => ({
  query: async <T,>(sql: string, ...params: unknown[]) => (await db.admin.query(sql, params)).rows as T[],
  exec: async (sql: string, ...params: unknown[]) => (await db.admin.query(sql, params)).rowCount ?? 0,
});
const plain = { reveal: (s: string) => s, protect: (s: string) => s };

async function snapshot(): Promise<BackupPayload> {
  const d = asDb();
  return buildPayload(d, await readCatalog(d), await appliedMigrations(d), plain, { appVersion: "t", createdAt: new Date().toISOString() });
}
async function restore(payload: BackupPayload, opts: { initial?: boolean } = {}): Promise<void> {
  const d = asDb();
  await q("BEGIN");
  try {
    const before = await linkedLogins(d);
    await replaceAll(d, await readCatalog(d), payload, plain, async () => {}, () => reconcileLogins(d, before, opts));
    await q("COMMIT");
  } catch (e) { await q("ROLLBACK"); throw e; }
}
const login = async (id: string) => (await q(`SELECT * FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0];
const user = async (id: string) => (await q(`SELECT * FROM public.users WHERE id = $1`, [id])).rows[0];

beforeAll(async () => {
  db = await startTestPg(["public"], ["public"], async (admin) => {
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, email, name, "passwordHash", "groupId", "isActive", "updatedAt") VALUES ('uadmin', 'admin@example.com', 'Admin', 'hash-1', 'gadmin', true, now())`);
  });
  await q(`SET search_path = public`);
}, 180_000);
afterAll(async () => { await db?.stop(); }, 60_000);

describe("restoring a schedule and the directory logins", () => {
  it("a backup made before a password change does not bring the old password back", async () => {
    const payload = await snapshot();
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = 'hash-2' WHERE id = 'uadmin'`);
    const sv = (await login("uadmin")).sessionVersion;
    await restore(payload);
    expect((await login("uadmin")).passwordHash).toBe("hash-2");
    expect((await user("uadmin")).passwordHash).toBeNull(); // card #753: a schedule holds no copy
    expect((await login("uadmin")).sessionVersion).toBe(sv + 1); // its sessions end
  });

  it("an older backup (no loginId, its own credentials) is linked by id and its credentials are ignored", async () => {
    const payload = await snapshot();
    payload.tables.users = payload.tables.users.map(({ loginId: _drop, ...r }) => ({ ...r, passwordHash: "hash-old" }));
    await restore(payload);
    const u = await user("uadmin");
    expect([u.loginId, u.passwordHash]).toEqual(["uadmin", null]);
    expect((await login("uadmin")).passwordHash).toBe("hash-2");
  });

  it("a row naming a login that no longer exists becomes a shell", async () => {
    const payload = await snapshot();
    payload.tables.users = [...payload.tables.users, { ...payload.tables.users[0], id: "ugone", loginId: "lgone", email: "user-10@example.com", isActive: false }];
    payload.counts.users = payload.tables.users.length;
    await restore(payload);
    const u = await user("ugone");
    expect([u.loginId, u.email, u.passwordHash]).toEqual([null, null, null]);
  });

  // Card #612 S2a r1 (Codex CRITICAL 1): a schedule backup can be downloaded by a schedule's own
  // administrators, so it must hold nobody's sign-in details. They live in the logins backup.
  it("a schedule backup carries no sign-in details, only each row's login", async () => {
    await q(`UPDATE yosched_dir.logins SET "totpSecret" = 'secret', "totpEnabled" = true, "failedAttempts" = 2, "lockedUntil" = now(), "mustChangePassword" = true WHERE id = 'uadmin'`);
    const payload = await snapshot();
    expect(payload.format).toBe(2);
    const row = payload.tables.users.find((r) => r.id === "uadmin")!;
    expect(row).toMatchObject({ loginId: "uadmin", email: null, passwordHash: null, totpSecret: null, totpEnabled: false, failedAttempts: 0, lockedUntil: null, mustChangePassword: false, sessionVersion: 0 });
    await restore(payload);
    const l = await login("uadmin");
    expect([l.passwordHash, l.totpSecret, l.totpEnabled]).toEqual(["hash-2", "secret", true]);
    expect((await user("uadmin")).passwordHash).toBeNull();
    await q(`UPDATE yosched_dir.logins SET "totpSecret" = NULL, "totpEnabled" = false, "failedAttempts" = 0, "lockedUntil" = NULL, "mustChangePassword" = false WHERE id = 'uadmin'`);
  });

  it("the schedule validator takes both payload formats and refuses a logins backup", async () => {
    const d = asDb();
    const catalog = await readCatalog(d);
    const applied = await appliedMigrations(d);
    const payload = await snapshot();
    expect(() => validatePayload(payload, catalog, applied)).not.toThrow();
    expect(() => validatePayload({ ...payload, format: 1 }, catalog, applied)).not.toThrow();
    expect(() => validatePayload({ ...payload, format: 3 }, catalog, applied)).toThrow(BackupFileError);
    expect(() => validatePayload({ ...payload, kind: "directory" }, catalog, applied)).toThrow(/logins backup/);
  });

  // Card #753 slice B: a server administrator needs no schedule access, so a schedule restore can't take
  // the last usable one away: the restore that leaves their row inactive, or unlinks every row, goes through.
  it("a restore that leaves the only server administrator's row inactive or unlinked goes through; they still sign in", async () => {
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "updatedAt") VALUES ('lother', 'user-4@example.com', 'Other', 'hash-o', now())`);
    const good = await snapshot();
    const payload = structuredClone(good);
    payload.tables.users = [
      ...payload.tables.users.map((r) => (r.id === "uadmin" ? { ...r, isActive: false } : r)),
      { ...payload.tables.users[0], id: "uother", loginId: "lother", name: "Other", isActive: true },
    ];
    payload.counts.users = payload.tables.users.length;
    await restore(payload);
    expect((await user("uadmin")).isActive).toBe(false);
    const unlinked = structuredClone(good);
    unlinked.tables.users = unlinked.tables.users.map((r) => (r.loginId ? { ...r, loginId: `gone-${r.id}` } : r));
    await restore(unlinked);
    expect((await user("uadmin")).loginId).toBeNull();
    const l = await login("uadmin");
    expect([l.isServerAdmin, l.email !== null, l.passwordHash !== null]).toEqual([true, true, true]);
    await restore(good);
    expect((await user("uadmin")).loginId).toBe("uadmin");
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'lother'`);
  });

  it("on an empty directory (a fresh server), an older backup's credentials seed the logins", async () => {
    const payload = await snapshot();
    payload.format = 1 as never;
    payload.tables.users = payload.tables.users.filter((r) => r.id === "uadmin").map(({ loginId: _drop, ...r }) => ({ ...r, email: "admin@example.com", passwordHash: "hash-old" }));
    payload.counts.users = payload.tables.users.length;
    await emptyDirectory();
    await restore(payload);
    const l = await login("uadmin");
    expect([l.passwordHash, l.email, l.isServerAdmin]).toEqual(["hash-old", "admin@example.com", true]);
    expect((await user("uadmin")).loginId).toBe("uadmin");
    // Card #753: the file's copy seeded the login, then was cleared from the schedule.
    expect([(await user("uadmin")).email, (await user("uadmin")).passwordHash]).toEqual([null, null]);
  });

  // Card #612 S2a r1 (Codex CRITICAL 2): first-run recovery restores the logins backup first;
  // a schedule backup alone (no sign-in details) would leave nobody able to sign in.
  it("a first-run restore of a schedule backup without the logins backup is refused", async () => {
    const payload = await snapshot();
    await emptyDirectory();
    await expect(restore(payload, { initial: true })).rejects.toThrow(/logins backup first/);
  });

  it("card #753: a first-run restore after the logins (a usable server administrator with no row anywhere) works", async () => {
    const payload = await snapshot();
    await emptyDirectory();
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('uadmin', 'admin@example.com', 'Admin', 'hash-3', true, now())`);
    await restore(payload, { initial: true });
    expect((await user("uadmin")).loginId).toBe("uadmin");
    expect((await user("uadmin")).passwordHash).toBeNull();
  });
});
