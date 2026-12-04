import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { startTestPg, type TestPg } from "@/lib/__tests__/pg-harness";

// Card #612 S3a (REVIEW #4055 r1): a server administrator's Users save that changes several of a
// login's sign-in details (email, password, server administration) applies them together, in ONE
// directory write. Separately, the first change ended the administrator's own session (it moves
// the session version) and the next one was then refused: a half-applied save and a 401.
// Through the REAL route and Prisma clients, on a REAL Postgres (a private embedded server).

const st = vi.hoisted(() => ({ me: "la", userId: "ua" }));
vi.mock("@/lib/auth-guard", () => {
  return {
    // The signed-in administrator: its claims as its token holds them right now.
    getSession: async () => {
      const { getLogin, getDirEpoch } = await import("@/lib/directory/logins");
      const l = await getLogin(st.me);
      const actor = { loginId: st.me, sv: l?.sessionVersion, ep: await getDirEpoch() };
      return { error: null, session: { user: { id: st.me } }, userId: st.userId, loginId: st.me, isServerAdmin: !!l?.isServerAdmin, groupLevel: 3, permissions: ["users:view", "users:edit"], actor };
    },
  };
});

const MAIN = "smain0000000000000000000";
let pg: TestPg;
type M = {
  route: typeof import("../route");
  sched: typeof import("@/lib/directory/schedules");
  ctx: typeof import("@/lib/schedule-context");
  prisma: typeof import("@/lib/prisma");
  dirClient: typeof import("@/lib/directory/client");
};
let m: M;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  m = {
    route: await import("../route"),
    sched: await import("@/lib/directory/schedules"),
    ctx: await import("@/lib/schedule-context"),
    prisma: await import("@/lib/prisma"),
    dirClient: await import("@/lib/directory/client"),
  };
  m.sched.setScheduleLoaderForTests(null); // the real directory
}, 180_000);

afterAll(async () => {
  await m?.prisma.disconnectAll();
  await m?.dirClient.closeDirPrisma();
  m?.sched.setScheduleLoaderForTests(async () => [{ id: MAIN, companyId: "cmain0000000000000000000", companySlug: "main", slug: "main", name: "Main", schemaName: "public", status: "ready" }]);
  await pg?.stop();
}, 60_000);

beforeEach(async () => {
  st.me = "la"; st.userId = "ua";
  await q(`SET session_replication_role = replica;
    DELETE FROM public.users; DELETE FROM public.groups; DELETE FROM yosched_dir.logins;
    INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "sessionVersion", "updatedAt") VALUES
      ('la', 'user-1@example.com', 'A', 'old-a', true, 4, now()), ('lb', 'user-2@example.com', 'B', 'old-b', true, 7, now()), ('lc', 'user-3@example.com', 'C', 'old-c', false, 1, now());
    INSERT INTO public.groups (id, name, permissions, level, "updatedAt") VALUES ('g1', 'Admins', ARRAY['users:view','users:edit'], 3, now());
    INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES
      ('ua', 'A', 'g1', 'la', true, now()), ('ub', 'B', 'g1', 'lb', true, now()), ('uc', 'C', 'g1', 'lc', true, now());
    SET session_replication_role = origin;`);
});

const put = (body: unknown) => m.ctx.runInScheduleId(MAIN, () => m.route.PUT({ json: async () => body } as unknown as NextRequest));
const login = async (id: string) => (await q(`SELECT email, "passwordHash" AS ph, "isServerAdmin" AS sa, "sessionVersion" AS sv, "mustChangePassword" AS mc FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0];
const NEW_PW = "Aa1!correct-horse-battery";

describe("card #612 S3a: one Users save, several sign-in details", () => {
  it("a server administrator changes their OWN email and password together: both apply, one session bump", async () => {
    const res = await put({ id: "ua", email: "user-9@example.com", password: NEW_PW });
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    const a = await login("la");
    expect(a.email).toBe("user-9@example.com");
    expect(a.ph).not.toBe("old-a");
    expect(a.mc).toBe(false); // their own password: no forced change
    expect(a.sv).toBe(5);
  });

  it("their own email, password AND giving up server administration (another remains): all apply", async () => {
    const res = await put({ id: "ua", email: "user-9@example.com", password: NEW_PW, isServerAdmin: false });
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(200);
    expect(await login("la")).toMatchObject({ email: "user-9@example.com", sa: false, sv: 5 });
    expect((await login("la")).ph).not.toBe("old-a");
  });

  it("someone else's email and password together: both apply, and they must change the password", async () => {
    const res = await put({ id: "uc", email: "user-8@example.com", password: NEW_PW });
    expect(res.status).toBe(200);
    expect(await login("lc")).toMatchObject({ email: "user-8@example.com", mc: true, sv: 2 });
  });

  it("all or nothing: when one detail is refused (the last server administrator), none of them change", async () => {
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'lb'`);
    const res = await put({ id: "ua", email: "user-9@example.com", password: NEW_PW, isServerAdmin: false });
    expect(res.status).toBe(409);
    expect(await login("la")).toMatchObject({ email: "user-1@example.com", ph: "old-a", sa: true, sv: 4 });
  });
});
