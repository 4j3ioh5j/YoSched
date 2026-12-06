import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { NextResponse } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #612 S4: the routes a company administrator uses (new schedule, copy, manage access), on a
// REAL Postgres (a private embedded server; never the live database). The signed-in login is set
// per test; everything below the session (the gates, the directory, the schedules) is real.

const who = vi.hoisted(() => ({ loginId: "lca", isServerAdmin: false }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/auth-guard", () => {
  return {
    getDirectorySession: async (opts: { serverAdmin?: boolean } = {}) => {
      if (opts.serverAdmin && !who.isServerAdmin) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }), session: null };
      const { getDirEpoch } = await import("@/lib/directory/logins");
      const sv = (await pg.admin.query(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [who.loginId])).rows[0].sessionVersion as number;
      return { error: null, session: { user: { id: who.loginId } }, loginId: who.loginId, isServerAdmin: who.isServerAdmin,
        actor: { loginId: who.loginId, sv, ep: await getDirEpoch() } };
    },
  };
});

let pg: TestPg;
let main: string;
let SMAIN: string;
const B = "cbbbbbbbbbbbbbbbbbbbbbbbb";
const SB = "cschedb00000000000000000b";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const post = (body: unknown) => new Request("http://localhost/api", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const as = (loginId: string, isServerAdmin = false) => { who.loginId = loginId; who.isServerAdmin = isServerAdmin; };

beforeAll(async () => {
  pg = await startTestPg(["public", "s_b"]);
  const m = (await q(`SELECT id, "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0];
  main = m.companyId; SMAIN = m.id;
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "updatedAt") VALUES ($1, 'bee', 'Bee', now())`, [B]);
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, $2, 'b', 'B', 's_b', 'ready', now())`, [SB, B]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now()),
    ('lca', 'user-2@example.com', 'Company Admin', false, now()),
    ('lx', 'user-3@example.com', 'Person X', false, now()),
    ('lmix', 'User-5@Example.com', 'Mixed Case', false, now())`);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca')`, [main]);
  for (const s of ["public", "s_b"]) {
    await q(`INSERT INTO ${s}.groups (id, name, permissions, "updatedAt") VALUES ('gadm', 'Admin', ARRAY['users:edit','users:view'], now()), ('gst', 'Staff', ARRAY[]::text[], now())`);
  }
  await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('uadm', 'Server Admin', 'gadm', 'ladmin', true, now())`);
  await q(`INSERT INTO s_b.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('ub1', 'Server Admin', 'gadm', 'ladmin', true, now())`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null); // the real directory: both schedules
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);

describe("card #612 S4: new schedule and copy routes (PLAN test 3)", () => {
  it("a company administrator makes a schedule in their company (201), not in another (403)", async () => {
    const { POST } = await import("@/app/api/dir/schedules/route");
    as("lca");
    expect((await POST(post({ companyId: B, name: "Not theirs", slug: "nottheirs" }))).status).toBe(403);
    expect((await q(`SELECT 1 FROM yosched_dir.schedules WHERE slug = 'nottheirs'`)).rowCount).toBe(0);
    const ok = await POST(post({ companyId: main, name: "Theirs", slug: "theirs2" }));
    expect(ok.status).toBe(201);
    const id = (await ok.json()).id as string;
    expect((await q(`SELECT status FROM yosched_dir.schedules WHERE id = $1`, [id])).rows[0].status).toBe("ready");
  }, 120_000);

  it("a company administrator may not copy another company's schedule (403)", async () => {
    const { POST } = await import("@/app/api/dir/schedules/copy/route");
    as("lca");
    expect((await POST(post({ sourceScheduleId: SB, name: "Stolen", slug: "stolen" }))).status).toBe(403);
    expect((await q(`SELECT 1 FROM yosched_dir.schedules WHERE slug = 'stolen'`)).rowCount).toBe(0);
  });
});

describe("card #612 S4: the manage-access route (PLAN test 5)", () => {
  it("a company administrator grants an existing login by email; another company's schedule is 403", async () => {
    const { POST } = await import("@/app/api/dir/access/route");
    const { schedulesForLogin } = await import("@/lib/directory/logins");
    as("lca");
    const r = await POST(post({ scheduleId: SMAIN, action: "grant", email: " user-3@example.com ", groupId: "gst" }));
    expect(r.status).toBe(200);
    expect((await schedulesForLogin("lx")).map((s) => s.id)).toEqual([SMAIN]);
    expect((await POST(post({ scheduleId: SB, action: "grant", email: "user-3@example.com", groupId: "gst" }))).status).toBe(403);
    expect((await q(`SELECT 1 FROM s_b.users WHERE "loginId" = 'lx'`)).rowCount).toBe(0);
  });

  it("a revoke ends the login's access there (the schedule no longer opens for it)", async () => {
    const { POST } = await import("@/app/api/dir/access/route");
    const { schedulesForLogin } = await import("@/lib/directory/logins");
    as("lca");
    expect((await POST(post({ scheduleId: SMAIN, action: "revoke", email: "user-3@example.com" }))).status).toBe(200);
    expect(await schedulesForLogin("lx")).toEqual([]);
  });

  it("a login whose email has capital letters: granted, revoked and made a company administrator by its email as stored (S4 r1)", async () => {
    const { POST } = await import("@/app/api/dir/access/route");
    const { schedulesForLogin } = await import("@/lib/directory/logins");
    as("lca");
    expect((await POST(post({ scheduleId: SMAIN, action: "grant", email: "User-5@Example.com", groupId: "gst" }))).status).toBe(200);
    expect((await schedulesForLogin("lmix")).map((s) => s.id)).toEqual([SMAIN]);
    expect((await POST(post({ scheduleId: SMAIN, action: "revoke", email: "User-5@Example.com" }))).status).toBe(200);
    expect(await schedulesForLogin("lmix")).toEqual([]);
    const admins = (await import("@/app/api/dir/companies/admins/route")).POST;
    as("ladmin", true);
    expect((await admins(post({ action: "add", companyId: B, email: "User-5@Example.com" }))).status).toBe(200);
    expect((await q(`SELECT "companyId" FROM yosched_dir.company_admins WHERE "loginId" = 'lmix'`)).rows.map((x) => x.companyId)).toEqual([B]);
    await q(`DELETE FROM yosched_dir.company_admins WHERE "loginId" = 'lmix'`);
  });

  it("an unknown email: a company administrator is refused (409) and no login is made", async () => {
    const { POST } = await import("@/app/api/dir/access/route");
    as("lca");
    const r = await POST(post({ scheduleId: SMAIN, action: "grant", email: "user-7@example.com", name: "New", groupId: "gst" }));
    expect(r.status).toBe(409);
    expect((await q(`SELECT 1 FROM yosched_dir.logins WHERE email = 'user-7@example.com'`)).rowCount).toBe(0);
  });

  it("an unknown email: a server administrator makes the login, sees its temporary password once, and it must be changed", async () => {
    const { POST } = await import("@/app/api/dir/access/route");
    as("ladmin", true);
    const r = await POST(post({ scheduleId: SB, action: "grant", email: " User-8@Example.com ", name: "Newcomer", groupId: "gst" }));
    expect(r.status).toBe(200);
    const out = await r.json();
    expect(typeof out.temporaryPassword).toBe("string");
    expect(out.temporaryPassword.length).toBeGreaterThanOrEqual(12);
    const l = (await q(`SELECT id, "mustChangePassword", "passwordHash" FROM yosched_dir.logins WHERE email = 'User-8@Example.com'`)).rows[0];
    expect(l.mustChangePassword).toBe(true);
    expect(l.passwordHash).not.toContain(out.temporaryPassword);
    expect((await q(`SELECT "isActive" FROM s_b.users WHERE "loginId" = $1`, [l.id])).rows[0].isActive).toBe(true);
    expect((await q(`SELECT action FROM yosched_dir.access_log WHERE "targetLoginId" = $1 ORDER BY at`, [l.id])).rows.map((x) => x.action).sort()).toEqual(["create-login", "grant"]);
  });

  it("a server administrator's grant that fails after making the login leaves no login behind", async () => {
    const { POST } = await import("@/app/api/dir/access/route");
    as("ladmin", true);
    const r = await POST(post({ scheduleId: SB, action: "grant", email: "user-9@example.com", name: "Nobody", groupId: "no-such-group" }));
    expect(r.status).toBe(400);
    expect((await q(`SELECT 1 FROM yosched_dir.logins WHERE email = 'user-9@example.com'`)).rowCount).toBe(0);
  });
});

describe("card #612 S4: the pages send administrators to manage (PLAN test 10, source)", () => {
  it("/schedules shows the menu's Admin link (card #733) and goes to /go only with no schedules AND no companies; /go sends an administrator to /admin", async () => {
    const { readFileSync } = await import("node:fs");
    const page = readFileSync("src/app/schedules/page.tsx", "utf8");
    expect(page).toMatch(/managedCompanies\(/);
    expect(page).toMatch(/<NavHeader admin=\{admin\} \/>/);
    expect(page).toMatch(/if \(!mine\.length && !companies\.length\) redirect\("\/go"\)/);
    const go = readFileSync("src/app/go/page.tsx", "utf8");
    expect(go).toMatch(/isAnyCompanyAdmin\(/);
    expect(go).toMatch(/redirect\(\s*["'`]\/admin["'`]\)/);
  });
});
