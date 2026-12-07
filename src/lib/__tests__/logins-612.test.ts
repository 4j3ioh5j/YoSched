import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #612 S2: logins live in the directory. These run the REAL migrations' SQL on a private
// Postgres: the copy of today's logins (the mirror kept for one release ended with card #753 slice B).

let db: TestPg;
const q = (sql: string, params: unknown[] = []) => db.admin.query(sql, params);
const user = async (id: string) => (await q(`SELECT * FROM public.users WHERE id = $1`, [id])).rows[0];
const login = async (id: string) => (await q(`SELECT * FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0];
/** Card #612 S3a: a login write names the session asking for it (rechecked under the row lock). */
const actorFor = async (id: string) => {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  return { loginId: id, sv: (await login(id)).sessionVersion as number, ep: await getDirEpoch() };
};

beforeAll(async () => {
  db = await startTestPg(["public", "s_b"], ["public", "s_b"], async (admin, schema) => {
    if (schema !== "public") return;
    // Today's first schedule, before the migration: an admin, a staff login, a shell, an inactive
    // admin-group login, and the epoch and one sign-in record.
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES
      ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now()),
      ('gstaff', 'Staff', ARRAY['schedule:view'], 1, now())`);
    await admin.query(`INSERT INTO users (id, email, name, "passwordHash", "groupId", "isActive", "sessionVersion", "updatedAt") VALUES
      ('uadmin', 'admin@example.com', 'Admin', 'hash-a', 'gadmin', true, 3, now()),
      ('ustaff', 'user-7@example.com', 'Staff One', 'hash-s', 'gstaff', true, 0, now()),
      ('ushell', NULL, 'Shell', NULL, 'gstaff', false, 0, now()),
      ('uformer', 'user-8@example.com', 'Former Admin', 'hash-f', 'gadmin', false, 0, now())`);
    await admin.query(`INSERT INTO auth_state (id, epoch, "updatedAt") VALUES ('default', 'epoch-before', now())`);
    await admin.query(`INSERT INTO login_logs (id, email, "userId", success) VALUES ('log1', 'admin@example.com', 'uadmin', true)`);
  });
}, 180_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await db?.stop();
}, 60_000);

describe("the S2 migration", () => {
  it("copies every row with an email or a password into the directory, under its own id", async () => {
    const ids = (await q(`SELECT id FROM yosched_dir.logins ORDER BY id`)).rows.map((r) => r.id);
    expect(ids).toEqual(["uadmin", "uformer", "ustaff"]);
    const a = await login("uadmin");
    expect([a.email, a.name, a.passwordHash, a.sessionVersion]).toEqual(["admin@example.com", "Admin", "hash-a", 3]);
    expect((await user("uadmin")).loginId).toBe("uadmin");
    expect((await user("ushell")).loginId).toBeNull();
  });

  it("makes server admins of exactly the active logins that can manage users", async () => {
    const admins = (await q(`SELECT id FROM yosched_dir.logins WHERE "isServerAdmin" ORDER BY id`)).rows.map((r) => r.id);
    expect(admins).toEqual(["uadmin"]);
  });

  it("keeps the epoch (no one is signed out by the deploy) and the sign-in history", async () => {
    expect((await q(`SELECT epoch FROM yosched_dir.auth_state`)).rows).toEqual([{ epoch: "epoch-before" }]);
    expect((await q(`SELECT "loginId" FROM yosched_dir.login_logs WHERE id = 'log1'`)).rows).toEqual([{ loginId: "uadmin" }]);
  });

  it("can run again without changing anything", async () => {
    const before = (await q(`SELECT * FROM yosched_dir.logins ORDER BY id`)).rows;
    const { readFileSync } = await import("node:fs");
    const path = await import("node:path");
    await db.inSchema("public", readFileSync(path.resolve(__dirname, "../../../prisma/migrations/20261225000000_logins_612/migration.sql"), "utf8"));
    // Card #753: and the migration that retires its mirror, as the deploy runs them.
    await db.inSchema("public", readFileSync(path.resolve(__dirname, "../../../prisma/migrations/20261227000000_retire_mirrors_753/migration.sql"), "utf8"));
    const after = (await q(`SELECT * FROM yosched_dir.logins ORDER BY id`)).rows;
    expect(after.map((r) => ({ ...r, updatedAt: null }))).toEqual(before.map((r) => ({ ...r, updatedAt: null })));
  });
});

// Card #753 slice B: the mirror between the directory and the first schedule is retired (its tests, and the
// mixed deploy window, are in retire-mirrors-753.test.ts).

describe("server administrators (owner decision #87)", () => {
  it("the last one can't be revoked or deleted", async () => {
    const L = await import("@/lib/directory/logins");
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = (id = 'uadmin')`);
    await expect(L.setServerAdmin(await actorFor("uadmin"), "uadmin", false)).rejects.toBeInstanceOf(L.ServerAdminGuardError);
    await expect(L.deleteLogin(await actorFor("uadmin"), "uadmin")).rejects.toBeInstanceOf(L.ServerAdminGuardError);
    expect((await login("uadmin")).isServerAdmin).toBe(true);
  });

  it("two revokes at the same moment: exactly one goes through, one administrator remains", async () => {
    const L = await import("@/lib/directory/logins");
    for (let round = 0; round < 5; round++) {
      await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = (id IN ('uadmin', 'ustaff'))`);
      // Both actors first: an await between the two calls would leave the first one's rejection unhandled meanwhile.
      const [a1, a2] = [await actorFor("uadmin"), await actorFor("ustaff")];
      const results = await Promise.allSettled([L.setServerAdmin(a1, "uadmin", false), L.setServerAdmin(a2, "ustaff", false)]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      expect((await q(`SELECT count(*)::int AS n FROM yosched_dir.logins WHERE "isServerAdmin"`)).rows[0].n).toBe(1);
    }
  });

  it("a login's reach lists the schedules whose users table has a row for it", async () => {
    const L = await import("@/lib/directory/logins");
    expect(await L.loginReach("uadmin")).toEqual(["smain0000000000000000000"]);
    expect(await L.loginReach("nobody")).toEqual([]);
  });
});

// Card #753 slice B: a server administrator who can sign in = a server-admin login with an email and a
// password. A schedule's rows and groups no longer count. The database checks it at commit (SQLSTATE
// P0612) when such a login stops being one or is deleted.
describe("a server administrator who can sign in always remains", () => {
  const P0612 = /P0612|no server administrator/;
  const only = async (...ids: string[]) => {
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = (id = ANY($1::text[]))`, [ids]);
  };

  it.each([
    ["deactivating the row", `UPDATE public.users SET "isActive" = false WHERE id = 'uadmin'`],
    ["detaching the row from its login", `UPDATE public.users SET "loginId" = NULL WHERE id = 'uadmin'`],
    ["moving the row into a group that can't manage users", `UPDATE public.users SET "groupId" = 'gstaff' WHERE id = 'uadmin'`],
    ["taking user management away from the row's group", `UPDATE public.groups SET permissions = ARRAY['users:view'] WHERE id = 'gadmin'`],
  ])("%s of the only one is allowed: no schedule access is needed", async (_what, sql) => {
    await only("uadmin");
    await q("BEGIN");
    try {
      await q(sql);
      await q("COMMIT");
    } catch (e) { await q("ROLLBACK"); throw e; }
    // Put it back for the next case.
    await q(`UPDATE public.users SET "isActive" = true, "loginId" = 'uadmin', "groupId" = 'gadmin' WHERE id = 'uadmin'`);
    await q(`UPDATE public.groups SET permissions = ARRAY['users:view','users:edit'] WHERE id = 'gadmin'`);
  });

  it("revoking the only usable one is refused even when one without a password is flagged", async () => {
    await only("uadmin");
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES ('lnopw', 'user-11@example.com', 'No password', true, now())`);
    await expect(q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'uadmin'`)).rejects.toThrow(P0612);
    const L = await import("@/lib/directory/logins");
    await expect(L.setServerAdmin(await actorFor("uadmin"), "uadmin", false)).rejects.toBeInstanceOf(L.ServerAdminGuardError);
    expect((await login("uadmin")).isServerAdmin).toBe(true);
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'lnopw'`);
  });

  it("the check runs at commit: a change undone later in the same transaction is allowed", async () => {
    await only("uadmin");
    await q("BEGIN");
    try {
      await q(`UPDATE yosched_dir.logins SET "passwordHash" = NULL WHERE id = 'uadmin'`);
      await q(`UPDATE yosched_dir.logins SET "passwordHash" = 'hash-a' WHERE id = 'uadmin'`);
      await q("COMMIT");
    } catch (e) { await q("ROLLBACK"); throw e; }
    expect((await login("uadmin")).passwordHash).toBe("hash-a");
  });

  it("clearing the password of one and revoking the other at the same moment: one usable administrator remains", async () => {
    const L = await import("@/lib/directory/logins");
    const { dirPrisma } = await import("@/lib/directory/client");
    for (let round = 0; round < 5; round++) {
      await q(`UPDATE yosched_dir.logins SET "passwordHash" = 'hash-a' WHERE id = 'uadmin'`);
      await only("uadmin", "ustaff");
      await Promise.allSettled([
        dirPrisma().$executeRawUnsafe(`UPDATE yosched_dir.logins SET "passwordHash" = NULL WHERE id = 'uadmin'`),
        L.setServerAdmin(await actorFor("ustaff"), "ustaff", false),
      ]);
      const usable = (await q(`SELECT count(*)::int AS n FROM yosched_dir.logins WHERE "isServerAdmin" AND email IS NOT NULL AND "passwordHash" IS NOT NULL`)).rows[0].n;
      expect(usable).toBeGreaterThanOrEqual(1);
    }
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = 'hash-a' WHERE id = 'uadmin'`);
    await only("uadmin");
  });

  it("the refusal is recognized through Prisma, from a single statement and from a transaction", async () => {
    const L = await import("@/lib/directory/logins");
    const { dirPrisma } = await import("@/lib/directory/client");
    await only("uadmin");
    const single = await dirPrisma().$executeRawUnsafe(`UPDATE yosched_dir.logins SET "email" = NULL WHERE id = 'uadmin'`).catch((e) => e);
    expect(L.isServerAdminGuardViolation(single)).toBe(true);
    const inTx = await dirPrisma().$transaction(async (tx) => { await tx.$executeRawUnsafe(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'uadmin'`); }).catch((e) => e);
    expect(L.isServerAdminGuardViolation(inTx)).toBe(true);
    expect(L.isServerAdminGuardViolation(new Error("something else"))).toBe(false);
  });

  it("someone who is not a server administrator can always be changed, even with none left", async () => {
    // A server with no server administrator at all (set up with the triggers off).
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false`);
    await q("COMMIT");
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = NULL WHERE id = 'ustaff'`);
    await q(`UPDATE public.users SET "isActive" = false WHERE id = 'ustaff'`);
    expect((await user("ustaff")).isActive).toBe(false);
    await only("uadmin");
  });
});
