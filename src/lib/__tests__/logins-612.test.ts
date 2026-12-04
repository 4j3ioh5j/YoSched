import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #612 S2: logins live in the directory. These run the REAL migrations' SQL on a private
// Postgres: the copy of today's logins, and the database-side mirror between the directory and
// the first schedule's users table (kept for one release, so a rollback accepts current passwords).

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
    const after = (await q(`SELECT * FROM yosched_dir.logins ORDER BY id`)).rows;
    expect(after.map((r) => ({ ...r, updatedAt: null }))).toEqual(before.map((r) => ({ ...r, updatedAt: null })));
  });
});

describe("the mirror between the directory and the first schedule", () => {
  it("a directory password change reaches public.users", async () => {
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = 'hash-a2', "sessionVersion" = 4 WHERE id = 'uadmin'`);
    const u = await user("uadmin");
    expect([u.passwordHash, u.sessionVersion]).toEqual(["hash-a2", 4]);
  });

  it("the previous build's password change in public.users reaches the directory", async () => {
    await q(`UPDATE public.users SET "passwordHash" = 'hash-s2', "mustChangePassword" = true WHERE id = 'ustaff'`);
    const l = await login("ustaff");
    expect([l.passwordHash, l.mustChangePassword]).toEqual(["hash-s2", true]);
  });

  it("two logins changed in one transaction are both mirrored (the guard is not left on)", async () => {
    await q(`BEGIN`);
    await q(`UPDATE yosched_dir.logins SET "failedAttempts" = 2 WHERE id = 'uadmin'`);
    await q(`UPDATE yosched_dir.logins SET "failedAttempts" = 3 WHERE id = 'ustaff'`);
    await q(`UPDATE public.users SET "totpEnabled" = true WHERE id = 'uformer'`);
    await q(`COMMIT`);
    expect((await user("uadmin")).failedAttempts).toBe(2);
    expect((await user("ustaff")).failedAttempts).toBe(3);
    expect((await login("uformer")).totpEnabled).toBe(true);
  });

  it("the previous build giving a shell an email and a password makes it a login", async () => {
    await q(`UPDATE public.users SET email = 'user-9@example.com', "passwordHash" = 'hash-sh' WHERE id = 'ushell'`);
    expect((await user("ushell")).loginId).toBe("ushell");
    expect((await login("ushell")).passwordHash).toBe("hash-sh");
  });

  it("the previous build creating a login inserts it into the directory", async () => {
    await q(`INSERT INTO public.users (id, email, name, "passwordHash", "groupId", "updatedAt") VALUES ('unew', 'user-3@example.com', 'New', 'hash-n', 'gstaff', now())`);
    expect((await user("unew")).loginId).toBe("unew");
    expect((await login("unew")).email).toBe("user-3@example.com");
  });

  it("linking a row to a login shows that login's credentials; unlinking clears them", async () => {
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "updatedAt") VALUES ('lx', 'x@example.com', 'X', 'hash-x', now())`);
    await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('ux', 'X', 'gstaff', 'lx', now())`);
    expect((await user("ux")).passwordHash).toBe("hash-x");
    await q(`UPDATE public.users SET "loginId" = NULL WHERE id = 'ux'`);
    const u = await user("ux");
    expect([u.email, u.passwordHash]).toEqual([null, null]);
    expect((await login("lx")).passwordHash).toBe("hash-x"); // the login itself is untouched
  });

  it("a row naming a login that does not exist is refused", async () => {
    await expect(q(`INSERT INTO public.users (id, name, "groupId", "loginId", "updatedAt") VALUES ('ubad', 'Bad', 'gstaff', 'nope', now())`)).rejects.toThrow(/does not exist/);
  });

  it("deleting a login unlinks its row and clears the credentials there", async () => {
    await q(`UPDATE public.users SET "loginId" = 'lx' WHERE id = 'ux'`);
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'lx'`);
    const u = await user("ux");
    expect([u.loginId, u.passwordHash]).toEqual([null, null]);
  });

  it("other schedules' users tables are never mirrored", async () => {
    await q(`INSERT INTO s_b.groups (id, name, "updatedAt") VALUES ('gb', 'Staff', now())`);
    await q(`INSERT INTO s_b.users (id, email, name, "passwordHash", "groupId", "updatedAt") VALUES ('ub', 'b@example.com', 'B', 'hash-b', 'gb', now())`);
    expect(await login("ub")).toBeUndefined();
    await q(`UPDATE yosched_dir.logins SET "passwordHash" = 'hash-a3' WHERE id = 'uadmin'`);
    expect((await q(`SELECT count(*)::int AS n FROM s_b.users WHERE "passwordHash" = 'hash-a3'`)).rows[0].n).toBe(0);
  });
});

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

// Card #612 S2a r1 (Codex CRITICAL 3): what is protected is a server administrator who can still
// sign in, i.e. a server-admin login with an active, linked row in a ready schedule. The database
// checks it at commit (SQLSTATE P0612) on every path that removes either part.
describe("a server administrator who can sign in always remains", () => {
  const P0612 = /P0612|no server administrator/;
  const only = async (...ids: string[]) => {
    await q(`UPDATE public.users SET "isActive" = true WHERE id IN ('uadmin', 'ustaff')`);
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = (id = ANY($1::text[]))`, [ids]);
    await q(`UPDATE public.users SET "groupId" = 'gstaff' WHERE id = 'ustaff' AND "groupId" <> 'gstaff'`);
  };
  // Two usable ones: ustaff also in a group that can manage users.
  const two = async () => {
    await only("uadmin");
    await q(`UPDATE public.users SET "groupId" = 'gadmin' WHERE id = 'ustaff'`);
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = (id IN ('uadmin', 'ustaff'))`);
  };

  it.each([
    ["deactivating the row", `UPDATE public.users SET "isActive" = false WHERE id = 'uadmin'`],
    ["detaching the row from its login", `UPDATE public.users SET "loginId" = NULL WHERE id = 'uadmin'`],
    ["deleting the row", `DELETE FROM public.users WHERE id = 'uadmin'`],
  ])("%s of the only one is refused", async (_what, sql) => {
    await only("uadmin");
    await expect(q(sql)).rejects.toThrow(P0612);
    const u = await user("uadmin");
    expect([u.isActive, u.loginId]).toEqual([true, "uadmin"]);
  });

  it("revoking the only usable one is refused even when an inactive one is flagged", async () => {
    await only("uadmin", "uformer"); // uformer's row is inactive: it can't sign in
    await expect(q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'uadmin'`)).rejects.toThrow(P0612);
    const L = await import("@/lib/directory/logins");
    await expect(L.setServerAdmin(await actorFor("uadmin"), "uadmin", false)).rejects.toBeInstanceOf(L.ServerAdminGuardError);
    expect((await login("uadmin")).isServerAdmin).toBe(true);
  });

  it("with a second usable one, the row can be deactivated", async () => {
    await two();
    await q(`UPDATE public.users SET "isActive" = false WHERE id = 'uadmin'`);
    expect((await user("uadmin")).isActive).toBe(false);
    await q(`UPDATE public.users SET "isActive" = true WHERE id = 'uadmin'`);
  });

  it("the check runs at commit: a change undone later in the same transaction is allowed", async () => {
    await only("uadmin");
    await q("BEGIN");
    try {
      await q(`UPDATE public.users SET "isActive" = false WHERE id = 'uadmin'`);
      await q(`UPDATE public.users SET "isActive" = true WHERE id = 'uadmin'`);
      await q("COMMIT");
    } catch (e) { await q("ROLLBACK"); throw e; }
    expect((await user("uadmin")).isActive).toBe(true);
  });

  it("a deactivation and a revoke at the same moment: one usable administrator remains", async () => {
    const L = await import("@/lib/directory/logins");
    const { dirPrisma } = await import("@/lib/directory/client");
    for (let round = 0; round < 5; round++) {
      await two();
      await Promise.allSettled([
        dirPrisma().$executeRawUnsafe(`UPDATE public.users SET "isActive" = false WHERE id = 'uadmin'`),
        L.setServerAdmin(await actorFor("ustaff"), "ustaff", false),
      ]);
      const usable = (await q(`SELECT count(*)::int AS n FROM public.users u JOIN yosched_dir.logins l ON l.id = u."loginId" WHERE u."isActive" AND l."isServerAdmin"`)).rows[0].n;
      expect(usable).toBeGreaterThanOrEqual(1);
    }
    await only("uadmin");
  });

  it("the refusal is recognized through Prisma, from a single statement and from a transaction", async () => {
    const L = await import("@/lib/directory/logins");
    const { dirPrisma } = await import("@/lib/directory/client");
    await only("uadmin");
    const single = await dirPrisma().$executeRawUnsafe(`UPDATE public.users SET "isActive" = false WHERE id = 'uadmin'`).catch((e) => e);
    expect(L.isServerAdminGuardViolation(single)).toBe(true);
    const inTx = await dirPrisma().$transaction(async (tx) => { await tx.$executeRawUnsafe(`UPDATE public.users SET "loginId" = NULL WHERE id = 'uadmin'`); }).catch((e) => e);
    expect(L.isServerAdminGuardViolation(inTx)).toBe(true);
    expect(L.isServerAdminGuardViolation(new Error("something else"))).toBe(false);
  });

  // Codex PLAN r2 (card #612 S2a): no "nothing linked, nothing to protect" pass. Removing the
  // last usable one also leaves nothing linked; that must still be refused.
  it("the last one is refused even when nobody else has access", async () => {
    await only("uadmin");
    const others = (await q(`UPDATE public.users SET "isActive" = false WHERE "isActive" AND "loginId" IS NOT NULL AND id <> 'uadmin' RETURNING id`)).rows.map((r) => r.id);
    expect(others).toContain("ustaff");
    await expect(q(`UPDATE public.users SET "isActive" = false WHERE id = 'uadmin'`)).rejects.toThrow(P0612);
    await expect(q(`UPDATE public.users SET "loginId" = NULL WHERE id = 'uadmin'`)).rejects.toThrow(P0612);
    await expect(q(`DELETE FROM public.users WHERE id = 'uadmin'`)).rejects.toThrow(P0612);
    expect((await user("uadmin")).isActive).toBe(true);
    await q(`UPDATE public.users SET "isActive" = true WHERE id = ANY($1::text[])`, [others]);
  });

  it("two deactivations of the only two at the same moment: one usable administrator remains", async () => {
    const { dirPrisma } = await import("@/lib/directory/client");
    const others = (await q(`UPDATE public.users SET "isActive" = false WHERE "isActive" AND "loginId" IS NOT NULL AND id NOT IN ('uadmin', 'ustaff') RETURNING id`)).rows.map((r) => r.id);
    for (let round = 0; round < 5; round++) {
      await two();
      await Promise.allSettled([
        dirPrisma().$executeRawUnsafe(`UPDATE public.users SET "isActive" = false WHERE id = 'uadmin'`),
        dirPrisma().$executeRawUnsafe(`UPDATE public.users SET "isActive" = false WHERE id = 'ustaff'`),
      ]);
      const usable = (await q(`SELECT count(*)::int AS n FROM public.users u JOIN yosched_dir.logins l ON l.id = u."loginId" WHERE u."isActive" AND l."isServerAdmin"`)).rows[0].n;
      expect(usable).toBeGreaterThanOrEqual(1);
    }
    await only("uadmin");
    await q(`UPDATE public.users SET "isActive" = true WHERE id = ANY($1::text[])`, [others]);
  });

  // Codex r2: managing sign-in details also needs a group that can manage users (the Users
  // page's routes ask for users:edit). Taking it away from the last one is refused too.
  it("moving the last one into a group that can't manage users is refused", async () => {
    await only("uadmin");
    await expect(q(`UPDATE public.users SET "groupId" = 'gstaff' WHERE id = 'uadmin'`)).rejects.toThrow(P0612);
    expect((await user("uadmin")).groupId).toBe("gadmin");
  });

  it("taking user management away from the last one's group is refused; another group's is fine", async () => {
    await only("uadmin");
    await expect(q(`UPDATE public.groups SET permissions = ARRAY['users:view'] WHERE id = 'gadmin'`)).rejects.toThrow(P0612);
    expect((await q(`SELECT permissions FROM public.groups WHERE id = 'gadmin'`)).rows[0].permissions).toContain("users:edit");
    await q(`UPDATE public.groups SET permissions = ARRAY['schedule:view','users:edit'] WHERE id = 'gstaff'`);
    await q(`UPDATE public.groups SET permissions = ARRAY['schedule:view'] WHERE id = 'gstaff'`);
  });

  it("a server administrator in a group that can't manage users does not count", async () => {
    await only("uadmin", "ustaff"); // ustaff is in Staff: can sign in, can't open the Users page
    await expect(q(`UPDATE public.users SET "isActive" = false WHERE id = 'uadmin'`)).rejects.toThrow(P0612);
    await only("uadmin");
  });

  it("someone who is not a server administrator can always be deactivated, even with none left", async () => {
    // A server with no server administrator at all (set up with the triggers off).
    await q("BEGIN");
    await q("SET LOCAL session_replication_role = replica");
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false`);
    await q("COMMIT");
    await q(`UPDATE public.users SET "isActive" = false WHERE id = 'ustaff'`);
    expect((await user("ustaff")).isActive).toBe(false);
    await only("uadmin");
  });
});

// Card #612 S2a r1 (Codex, rollback): the previous build's restore pauses the triggers, writes
// the backup's credentials, then re-runs every row (UPDATE id = id, so OLD = NEW). The mirror
// must still carry those credentials into the directory, or the two disagree after a rollback.
describe("the previous build restoring a backup during a rollback", () => {
  it("leaves the directory with the credentials the restored rows carry", async () => {
    await q(`ALTER TABLE public.users DISABLE TRIGGER USER`);
    await q(`UPDATE public.users SET "passwordHash" = 'hash-rolled', "mustChangePassword" = true WHERE id = 'ustaff'`);
    await q(`ALTER TABLE public.users ENABLE TRIGGER USER`);
    await q(`UPDATE public.users SET id = id`);
    const l = await login("ustaff");
    expect([l.passwordHash, l.mustChangePassword]).toEqual(["hash-rolled", true]);
  });

  it("a plain row update that leaves the credentials alone writes nothing to the directory", async () => {
    const before = (await login("uadmin")).updatedAt;
    await q(`UPDATE public.users SET name = 'Admin Renamed' WHERE id = 'uadmin'`);
    expect((await login("uadmin")).updatedAt).toEqual(before);
  });
});
