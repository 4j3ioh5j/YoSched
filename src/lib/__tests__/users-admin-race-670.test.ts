import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #670: two Users-page edits at the same moment must never both pass the last-administrator
// check. Every save path runs the check inside its write's transaction, under the users lock
// (writeWithUsersAdminCheck). On a REAL Postgres (a private embedded server; never the live database).
//
// The race is made certain: each write waits (up to WAIT_MS) until the other has also reached its
// write. Without the lock both reach it on the same snapshot and both commit (no administrator left);
// with it the second waits at the lock, the first gives up waiting and commits, and the second then
// sees one administrator left and is refused.

let pg: TestPg;
const SB = "cschedb00000000000000000b";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const WAIT_MS = 700;

beforeAll(async () => {
  pg = await startTestPg(["public", "s_b"]);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "updatedAt") VALUES ('cbbbbbbbbbbbbbbbbbbbbbbbb', 'bee', 'Bee', now())`);
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, 'cbbbbbbbbbbbbbbbbbbbbbbbb', 'b', 'B', 's_b', 'ready', now())`, [SB]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now()),
    ('la1', 'User-4@Example.com', 'Admin One', false, now()),
    ('la2', 'user-5@example.com', 'Admin Two', false, now())`);
  await q(`INSERT INTO public.groups (id, name, permissions, "updatedAt") VALUES ('gadm', 'Admin', ARRAY['users:edit','users:view'], now())`);
  await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('uadm', 'Server Admin', 'gadm', 'ladmin', true, now())`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);

beforeEach(async () => {
  // Two administrators, each in a group of their own, and a plain group.
  await q(`SET session_replication_role = replica`);
  await q(`DELETE FROM s_b.users; DELETE FROM s_b.groups`);
  await q(`INSERT INTO s_b.groups (id, name, permissions, "updatedAt") VALUES
    ('gadm', 'Admin', ARRAY['users:edit','users:view'], now()), ('gadm2', 'Admin 2', ARRAY['users:edit'], now()), ('gst', 'Staff', ARRAY[]::text[], now())`);
  await q(`INSERT INTO s_b.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES
    ('ub1', 'Admin One', 'gadm', 'la1', true, now()), ('ub2', 'Admin Two', 'gadm2', 'la2', true, now())`);
  await q(`SET session_replication_role = DEFAULT`);
});

const admins = async () => (await q(`SELECT count(*)::int n FROM s_b.users u JOIN s_b.groups g ON g.id = u."groupId" WHERE u."isActive" AND 'users:edit' = ANY(g.permissions)`)).rows[0].n as number;

/** Each write waits until both have reached their write, or WAIT_MS. */
function meeting() {
  let arrived = 0;
  let release: () => void = () => {};
  const all = new Promise<void>((r) => { release = r; });
  return async () => {
    if (++arrived === 2) release();
    await Promise.race([all, new Promise((r) => setTimeout(r, WAIT_MS))]);
  };
}

/** As a gated route runs: the schedule's write gate held shared, in the schedule. */
async function inB<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SB).shared(() => runInScheduleId(SB, fn));
}

async function race(a: (meet: () => Promise<void>) => Promise<unknown>, b: (meet: () => Promise<void>) => Promise<unknown>) {
  const meet = meeting();
  return Promise.allSettled([inB(() => a(meet)), inB(() => b(meet))]);
}

describe("card #670: the last-administrator check runs under the users lock", () => {
  it("two deactivations of the last two administrators at the same moment: exactly one is refused", async () => {
    const { writeWithUsersAdminCheck, AdminGuardError } = await import("@/lib/user-lifecycle");
    const off = (id: string) => (meet: () => Promise<void>) => writeWithUsersAdminCheck({ kind: "updateUser", userId: id, isActive: false }, async (tx) => {
      await meet();
      return tx.user.update({ where: { id }, data: { isActive: false } });
    });
    const r = await race(off("ub1"), off("ub2"));
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    const refused = r.filter((x): x is PromiseRejectedResult => x.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(AdminGuardError);
    expect(await admins()).toBe(1);
  }, 60_000);

  it("a demotion and a delete at the same moment: exactly one is refused", async () => {
    const { writeWithUsersAdminCheck, AdminGuardError } = await import("@/lib/user-lifecycle");
    const r = await race(
      (meet) => writeWithUsersAdminCheck({ kind: "updateUser", userId: "ub1", groupId: "gst" }, async (tx) => { await meet(); return tx.user.update({ where: { id: "ub1" }, data: { groupId: "gst" } }); }),
      (meet) => writeWithUsersAdminCheck({ kind: "deleteUser", userId: "ub2" }, async (tx) => { await meet(); return tx.user.delete({ where: { id: "ub2" } }); }),
    );
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(r.filter((x) => x.status === "rejected").map((x) => (x as PromiseRejectedResult).reason)).toEqual([expect.any(AdminGuardError)]);
    expect(await admins()).toBe(1);
  }, 60_000);

  it("a group permission edit and a deactivation at the same moment: exactly one is refused", async () => {
    const { writeWithUsersAdminCheck, AdminGuardError } = await import("@/lib/user-lifecycle");
    const r = await race(
      (meet) => writeWithUsersAdminCheck({ kind: "updateGroupPermissions", groupId: "gadm2", permissions: [] }, async (tx) => { await meet(); return tx.group.update({ where: { id: "gadm2" }, data: { permissions: [] } }); }),
      (meet) => writeWithUsersAdminCheck({ kind: "updateUser", userId: "ub1", isActive: false }, async (tx) => { await meet(); return tx.user.update({ where: { id: "ub1" }, data: { isActive: false } }); }),
    );
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(r.filter((x) => x.status === "rejected").map((x) => (x as PromiseRejectedResult).reason)).toEqual([expect.any(AdminGuardError)]);
    expect(await admins()).toBe(1);
  }, 60_000);

  it("a Users-page deactivation and a manage-access revoke at the same moment: exactly one is refused", async () => {
    const { writeWithUsersAdminCheck, AdminGuardError } = await import("@/lib/user-lifecycle");
    const { changeAccess } = await import("@/lib/directory/access");
    const { getDirEpoch } = await import("@/lib/directory/logins");
    const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = 'ladmin'`)).rows[0].sessionVersion as number;
    const actor = { loginId: "ladmin", sv, ep: await getDirEpoch() };
    const r = await race(
      (meet) => writeWithUsersAdminCheck({ kind: "updateUser", userId: "ub1", isActive: false }, async (tx) => { await meet(); return tx.user.update({ where: { id: "ub1" }, data: { isActive: false } }); }),
      async (meet) => { await meet(); return changeAccess(actor, { scheduleId: SB, action: "revoke", targetLoginId: "la2" }); },
    );
    expect(r.filter((x) => x.status === "fulfilled")).toHaveLength(1);
    expect(r.filter((x) => x.status === "rejected").map((x) => (x as PromiseRejectedResult).reason)).toEqual([expect.any(AdminGuardError)]);
    expect(await admins()).toBe(1);
  }, 60_000);

  it("a lock wait that outlives the transaction (P2028) is a 409 try-again on both the Users page and the access page, and writes nothing", async () => {
    const { writeWithUsersAdminCheck, ConcurrentChangeError, isConcurrentChangeFailure } = await import("@/lib/user-lifecycle");
    const { changeAccess, AccessError } = await import("@/lib/directory/access");
    const { getDirEpoch } = await import("@/lib/directory/logins");
    expect(isConcurrentChangeFailure({ code: "P2028" })).toBe(true);
    expect(isConcurrentChangeFailure({ code: "P2034" })).toBe(true);
    expect(isConcurrentChangeFailure({ code: "40P01" })).toBe(true);
    expect(isConcurrentChangeFailure(new Error("deadlock detected"))).toBe(true);
    expect(isConcurrentChangeFailure({ code: "P2002" })).toBe(false);
    expect(isConcurrentChangeFailure(null)).toBe(false);
    const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = 'ladmin'`)).rows[0].sessionVersion as number;
    const actor = { loginId: "ladmin", sv, ep: await getDirEpoch() };
    // Another session holds the users lock past both transactions' 15 s limit, then lets go (the waiting LOCK
    // statement only returns then; Prisma reports the expired transaction as P2028).
    await q(`BEGIN`);
    await q(`LOCK TABLE s_b.users IN SHARE ROW EXCLUSIVE MODE`);
    const release = new Promise<void>((res) => setTimeout(() => { void q(`ROLLBACK`).then(() => res(), () => res()); }, 16_000));
    let r: PromiseSettledResult<unknown>[];
    try {
      r = await Promise.allSettled([
        inB(() => writeWithUsersAdminCheck({ kind: "updateUser", userId: "ub1", isActive: false }, (tx) => tx.user.update({ where: { id: "ub1" }, data: { isActive: false } }))),
        changeAccess(actor, { scheduleId: SB, action: "revoke", targetLoginId: "la2" }),
      ]);
    } finally {
      await release;
    }
    expect((r[0] as PromiseRejectedResult).reason).toBeInstanceOf(ConcurrentChangeError);
    const accessErr = (r[1] as PromiseRejectedResult).reason;
    expect(accessErr).toBeInstanceOf(AccessError);
    expect(accessErr.status).toBe(409);
    expect(await admins()).toBe(2);
  }, 60_000);

  it("a refused check writes nothing, and a change that keeps an administrator goes through", async () => {
    const { writeWithUsersAdminCheck, AdminGuardError } = await import("@/lib/user-lifecycle");
    await inB(() => writeWithUsersAdminCheck({ kind: "updateUser", userId: "ub1", isActive: false }, (tx) => tx.user.update({ where: { id: "ub1" }, data: { isActive: false } })));
    let wrote = false;
    await expect(inB(() => writeWithUsersAdminCheck({ kind: "updateUser", userId: "ub2", isActive: false }, async (tx) => { wrote = true; return tx.user.update({ where: { id: "ub2" }, data: { isActive: false } }); })))
      .rejects.toBeInstanceOf(AdminGuardError);
    expect(wrote).toBe(false);
    expect(await admins()).toBe(1);
  }, 60_000);
});

describe("card #670: every Users-page save path that can remove an administrator writes through the locked check", () => {
  const src = (p: string) => readFileSync(path.join(process.cwd(), p), "utf8");
  // Each write that can shrink the administrators must sit inside a writeWithUsersAdminCheck callback.
  const cases: [string, RegExp][] = [
    ["src/app/api/users/route.ts", /writeWithUsersAdminCheck\(\s*adminChange,[\s\S]*?tx\.user\.update\(/],
    ["src/app/api/users/route.ts", /writeWithUsersAdminCheck\(\s*\{\s*kind:\s*"deleteUser"[\s\S]*?tx\.user\.delete\(/],
    ["src/app/api/users/reset/route.ts", /writeWithUsersAdminCheck\(\s*\{\s*kind:\s*"updateUser"[\s\S]*?tx\.user\.update\(/],
    ["src/app/api/settings/groups/route.ts", /writeWithUsersAdminCheck\([\s\S]*?tx\.group\.update\(/],
  ];
  for (const [file, re] of cases) {
    it(`${file}: ${re.source.slice(0, 60)}`, () => { expect(src(file)).toMatch(re); });
  }
  it("no route writes users or a group's permissions outside it (no bare prisma.user.update/delete, prisma.group.update)", () => {
    expect(src("src/app/api/users/route.ts")).not.toMatch(/prisma\.user\.(update|delete)\(/);
    expect(src("src/app/api/users/reset/route.ts")).not.toMatch(/prisma\.user\.update\(/);
    expect(src("src/app/api/settings/groups/route.ts")).not.toMatch(/prisma\.group\.update\(/);
  });
});
