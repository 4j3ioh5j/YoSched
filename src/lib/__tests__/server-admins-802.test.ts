import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #802: a server administrator adds and removes server administrators from the server's own page, against a
// private embedded Postgres (never the live database). Add finds the person by the email they sign in with,
// exactly as sign-in does; Remove refuses the last one (the existing guard) and a row changed since the page
// loaded. Both recheck the actor's session and role inside the directory write.

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const T = 60_000;

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}
const admins = async () => (await q(`SELECT id FROM yosched_dir.logins WHERE "isServerAdmin" ORDER BY id`)).rows.map((r) => r.id as string);
const statusOf = async (p: Promise<unknown>) => {
  const { ServerAdminChangeError, ServerAdminGuardError, NotServerAdminError } = await import("@/lib/directory/logins");
  try { await p; } catch (e) {
    if (e instanceof ServerAdminChangeError) return e.status;
    if (e instanceof ServerAdminGuardError) return "guard";
    if (e instanceof NotServerAdminError) return 403;
    throw e;
  }
  return 0;
};

beforeAll(async () => {
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now()), ('usecond', 'Second', 'gadmin', true, 'luser', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now()),
    ('luser', 'User-2@Example.com', 'Someone', 'hash-2', false, now()),
    ('lother', 'user-3@example.com', 'Another', 'hash-3', false, now())`);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
}, 180_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  const { forgetScheduleList } = await import("@/lib/directory/schedules");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
  forgetScheduleList();
});

describe("adding and removing server administrators (card #802)", () => {
  it("adds a person by the email they sign in with, matched exactly as sign-in matches it", async () => {
    const { addServerAdminByEmail, findLoginByEmail } = await import("@/lib/directory/logins");
    // Whatever sign-in finds for a spelling, Add finds the same login (or none).
    for (const spelling of ["User-2@Example.com", "user-2@example.com", "USER-2@EXAMPLE.COM"]) {
      const signIn = await findLoginByEmail(spelling);
      if (!signIn) expect(await statusOf(addServerAdminByEmail(await actor(), spelling))).toBe(404);
    }
    const added = await addServerAdminByEmail(await actor(), "User-2@Example.com");
    expect(added).toEqual({ id: "luser", name: "Someone", email: "User-2@Example.com" });
    expect(await admins()).toEqual(["ladmin", "luser"]);
  }, T);

  it("refuses an email nobody signs in with (404), and one already a server administrator (409)", async () => {
    const { addServerAdminByEmail } = await import("@/lib/directory/logins");
    expect(await statusOf(addServerAdminByEmail(await actor(), "user-9@example.com"))).toBe(404);
    expect(await statusOf(addServerAdminByEmail(await actor(), ""))).toBe(400);
    expect(await statusOf(addServerAdminByEmail(await actor(), "x".repeat(321)))).toBe(400);
    expect(await statusOf(addServerAdminByEmail(await actor(), "user-1@example.com"))).toBe(409);
    expect(await admins()).toEqual(["ladmin", "luser"]);
  }, T);

  it("only a server administrator may add or remove (rechecked inside the write)", async () => {
    const { addServerAdminByEmail, removeServerAdmin } = await import("@/lib/directory/logins");
    const lother = await actor("lother");
    expect(await statusOf(addServerAdminByEmail(lother, "user-3@example.com"))).toBe(403);
    expect(await statusOf(removeServerAdmin(lother, "luser"))).toBe(403);
    expect(await admins()).toEqual(["ladmin", "luser"]);
  }, T);

  it("removes a server administrator; one who is not one any more is refused as changed (409)", async () => {
    const { removeServerAdmin } = await import("@/lib/directory/logins");
    await removeServerAdmin(await actor(), "luser");
    expect(await admins()).toEqual(["ladmin"]);
    expect(await statusOf(removeServerAdmin(await actor(), "luser"))).toBe(409);
    expect(await statusOf(removeServerAdmin(await actor(), "lnobody"))).toBe(404);
  }, T);

  it("refuses (409) when the email moved to another login between the lookup and the lock (review #5372)", async () => {
    const { addServerAdminByEmail } = await import("@/lib/directory/logins");
    const before = await admins();
    const r = addServerAdminByEmail(await actor(), "user-3@example.com", {
      afterLookup: async () => { await q(`UPDATE yosched_dir.logins SET email = 'user-4@example.com' WHERE id = 'lother'`); },
    });
    expect(await statusOf(r)).toBe(409);
    expect(await admins()).toEqual(before);
    await q(`UPDATE yosched_dir.logins SET email = 'user-3@example.com' WHERE id = 'lother'`);
  }, T);

  it("never removes the last server administrator, not even oneself", async () => {
    const { removeServerAdmin, addServerAdminByEmail } = await import("@/lib/directory/logins");
    expect(await statusOf(removeServerAdmin(await actor(), "ladmin"))).toBe("guard");
    expect(await admins()).toEqual(["ladmin"]);
    // With another one in place, removing oneself is allowed.
    await addServerAdminByEmail(await actor(), "User-2@Example.com");
    await removeServerAdmin(await actor(), "ladmin");
    expect(await admins()).toEqual(["luser"]);
  }, T);
});
