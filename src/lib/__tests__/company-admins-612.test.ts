import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #612 S4: companies and company administrators, on a REAL Postgres (a private embedded server;
// never the live database): the orphan-role trigger, who may make companies and name their
// administrators, sign-in for a role with no schedule rows, reach, and the ready flip's recheck.

let pg: TestPg;
let main: string; // the first company
const B = "cbbbbbbbbbbbbbbbbbbbbbbbb";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const roles = async (loginId: string) => (await q(`SELECT "companyId" FROM yosched_dir.company_admins WHERE "loginId" = $1 ORDER BY 1`, [loginId])).rows.map((r) => r.companyId);

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  main = (await q(`SELECT "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].companyId;
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "updatedAt") VALUES ($1, 'bee', 'Bee', now())`, [B]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now()),
    ('lca', 'user-2@example.com', 'Company Admin', false, now()),
    ('lnone', 'user-3@example.com', 'Nobody', false, now()),
    ('lstaff', 'user-4@example.com', 'Staff', false, now()),
    ('lmixed', 'User-6@Example.com', 'Mixed Case', false, now())`);
  await q(`INSERT INTO public.groups (id, name, permissions, "updatedAt") VALUES ('gadm', 'Admin', ARRAY['users:edit','users:view'], now()), ('gst', 'Staff', ARRAY[]::text[], now())`);
  await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES
    ('uadm', 'Server Admin', 'gadm', 'ladmin', true, now()), ('ust', 'Staff', 'gst', 'lstaff', true, now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

async function actor(id: string) {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}

describe("card #612 S4: a role whose login is gone is removed at commit", () => {
  it("deleting the login removes its roles; deleting and inserting it again in one transaction keeps them; a rollback keeps them", async () => {
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES ('ltmp', 'user-9@example.com', 'Tmp', now())`);
    await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'ltmp'), ($2, 'ltmp')`, [main, B]);
    // A restore: every login deleted and inserted again in one transaction.
    await q(`BEGIN`);
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'ltmp'`);
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES ('ltmp', 'user-9@example.com', 'Tmp', now())`);
    await q(`COMMIT`);
    expect(await roles("ltmp")).toEqual([main, B].sort());
    await q(`BEGIN`);
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'ltmp'`);
    await q(`ROLLBACK`);
    expect(await roles("ltmp")).toEqual([main, B].sort());
    // Left out for good: the roles go too, and bringing the login id back later does not revive them.
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'ltmp'`);
    expect(await roles("ltmp")).toEqual([]);
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES ('ltmp', 'user-9@example.com', 'Tmp', now())`);
    expect(await roles("ltmp")).toEqual([]);
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'ltmp'`);
  });
});

describe("card #612 S4: companies and their administrators are a server administrator's to manage", () => {
  it("a server administrator makes a company; an address that is reserved, malformed or taken is refused", async () => {
    const C = await import("@/lib/directory/company-admin");
    const made = await C.createCompany(await actor("ladmin"), { name: "Cee", slug: "cee" });
    expect(made).toMatchObject({ slug: "cee", name: "Cee" });
    await expect(C.createCompany(await actor("ladmin"), { name: "Again", slug: "cee" })).rejects.toBeInstanceOf(C.CompanySlugTakenError);
    await expect(C.createCompany(await actor("ladmin"), { name: "Reserved", slug: "schedules" })).rejects.toBeInstanceOf(C.CompanyInputError);
    await expect(C.createCompany(await actor("ladmin"), { name: "Bad", slug: "-x" })).rejects.toBeInstanceOf(C.CompanyInputError);
  });

  it("anyone else is refused, a company administrator included", async () => {
    const C = await import("@/lib/directory/company-admin");
    const { NotServerAdminError } = await import("@/lib/directory/dir-write");
    await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca') ON CONFLICT DO NOTHING`, [main]);
    await expect(C.createCompany(await actor("lca"), { name: "Mine", slug: "mine" })).rejects.toBeInstanceOf(NotServerAdminError);
    await expect(C.addCompanyAdmin(await actor("lca"), main, "user-3@example.com")).rejects.toBeInstanceOf(NotServerAdminError);
    await expect(C.removeCompanyAdmin(await actor("lca"), main, "lca")).rejects.toBeInstanceOf(NotServerAdminError);
    expect(await roles("lnone")).toEqual([]);
    expect(await roles("lca")).toEqual([main]);
  });

  it("adds an existing login by email and removes it; an unknown email is refused", async () => {
    const C = await import("@/lib/directory/company-admin");
    expect(await C.addCompanyAdmin(await actor("ladmin"), B, " user-3@example.com ")).toEqual({ loginId: "lnone" });
    expect(await roles("lnone")).toEqual([B]);
    expect((await q(`SELECT "createdBy" FROM yosched_dir.company_admins WHERE "loginId" = 'lnone'`)).rows[0].createdBy).toBe("ladmin");
    await expect(C.addCompanyAdmin(await actor("ladmin"), B, "user-99@example.com")).rejects.toBeInstanceOf(C.UnknownLoginError);
    expect(await C.removeCompanyAdmin(await actor("ladmin"), B, "lnone")).toBe(true);
    expect(await roles("lnone")).toEqual([]);
  });

  it("a login whose email has capital letters is found exactly as sign-in finds it (S4 r1)", async () => {
    const C = await import("@/lib/directory/company-admin");
    expect(await C.addCompanyAdmin(await actor("ladmin"), B, "User-6@Example.com")).toEqual({ loginId: "lmixed" });
    expect(await roles("lmixed")).toEqual([B]);
    expect(await C.removeCompanyAdmin(await actor("ladmin"), B, "lmixed")).toBe(true);
    expect(await roles("lmixed")).toEqual([]);
  });

  it("canManageCompany and managedCompanies follow the roles; an inactive company gives nothing", async () => {
    const C = await import("@/lib/directory/company-admin");
    expect(await C.canManageCompany("ladmin", B)).toBe(true);
    expect(await C.canManageCompany("lca", main)).toBe(true);
    expect(await C.canManageCompany("lca", B)).toBe(false);
    expect((await C.managedCompanies("lca")).map((c) => c.id)).toEqual([main]);
    await q(`UPDATE yosched_dir.companies SET status = 'archived' WHERE id = $1`, [main]);
    expect(await C.canManageCompany("lca", main)).toBe(false);
    expect(await C.managedCompanies("lca")).toEqual([]);
    await q(`UPDATE yosched_dir.companies SET status = 'active' WHERE id = $1`, [main]);
  });
});

describe("card #612 S4: a company administrator with no schedule rows can still sign in", () => {
  it("loginMaySignIn: server administrator, company administrator of an active company, or an active row", async () => {
    const L = await import("@/lib/directory/logins");
    expect(await L.loginMaySignIn("lca")).toBe(true); // a role, no users row
    expect(await L.loginMaySignIn("lstaff")).toBe(true); // a row
    expect(await L.loginMaySignIn("lnone")).toBe(false);
    await q(`UPDATE yosched_dir.companies SET status = 'archived' WHERE id = $1`, [main]);
    expect(await L.loginMaySignIn("lca")).toBe(false);
    await q(`UPDATE yosched_dir.companies SET status = 'active' WHERE id = $1`, [main]);
    await q(`UPDATE public.users SET "isActive" = false WHERE id = 'ust'`);
    expect(await L.loginMaySignIn("lstaff")).toBe(false);
    await q(`UPDATE public.users SET "isActive" = true WHERE id = 'ust'`);
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES ('ladm2', 'user-8@example.com', 'Second', true, now())`);
    expect(await L.loginMaySignIn("ladm2")).toBe(true); // a server administrator with no row
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'ladm2'`);
  });

  it("the two-factor count counts the same logins", async () => {
    const L = await import("@/lib/directory/logins");
    expect(await L.countActiveLoginsWithoutTotp()).toBe(3); // ladmin, lca, lstaff
    await q(`UPDATE yosched_dir.logins SET "totpEnabled" = true WHERE id = 'lca'`);
    expect(await L.countActiveLoginsWithoutTotp()).toBe(2);
    await q(`UPDATE yosched_dir.logins SET "totpEnabled" = false WHERE id = 'lca'`);
  });

  it("the sign-in gates use loginMaySignIn (source)", async () => {
    const { readFileSync } = await import("node:fs");
    for (const f of ["src/lib/auth.ts", "src/app/api/auth/pre-check/route.ts"]) {
      const src = readFileSync(f, "utf8");
      expect(src).toContain("loginMaySignIn(");
      expect(src).not.toContain("loginActiveAnywhere");
    }
  });
});

describe("card #612 S4: a company administrator's login is not removed as unused", () => {
  it("reach counts the role, and deleteLogin keeps the login", async () => {
    const L = await import("@/lib/directory/logins");
    expect(await L.loginReach("lca")).toEqual([`company:${main}`]);
    expect(await L.deleteLogin(await actor("ladmin"), "lca")).toBe(false);
    expect((await q(`SELECT 1 FROM yosched_dir.logins WHERE id = 'lca'`)).rowCount).toBe(1);
  });
});

describe("card #612 S4: a company administrator makes schedules in their company; the flip checks again", () => {
  it("a company administrator makes one in their company", async () => {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const made = await provisionSchedule({ companyId: main, name: "Theirs", slug: "theirs", creator: { loginId: "lca", name: "Company Admin" } });
    const users = (await q(`SELECT u."loginId", g.name grp FROM ${made.schemaName}.users u JOIN ${made.schemaName}.groups g ON g.id = u."groupId"`)).rows;
    expect(users).toEqual([{ loginId: "lca", grp: "Admin" }]);
  }, 120_000);

  it("a role removed before the flip fails the run, leaving nothing behind", async () => {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { NotCompanyAdminError } = await import("@/lib/directory/company-admin");
    await expect(provisionSchedule({ companyId: B, name: "Not theirs", slug: "nope", creator: { loginId: "lca", name: "Company Admin" } }))
      .rejects.toBeInstanceOf(NotCompanyAdminError);
    await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca')`, [B]);
    await expect(provisionSchedule({ companyId: B, name: "Gone", slug: "gone", creator: { loginId: "lca", name: "Company Admin" } }, {
      beforeFlip: async () => { await q(`DELETE FROM yosched_dir.company_admins WHERE "companyId" = $1 AND "loginId" = 'lca'`, [B]); },
    })).rejects.toBeInstanceOf(NotCompanyAdminError);
    expect((await q(`SELECT 1 FROM yosched_dir.schedules WHERE slug IN ('nope', 'gone')`)).rowCount).toBe(0);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.schedules s WHERE NOT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = s."schemaName")`)).rows[0].n).toBe(0);
  }, 120_000);

  it("a role removal waits for a flip in progress (the flip's schedules lock), so the schedule made keeps its creator", async () => {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const C = await import("@/lib/directory/company-admin");
    await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca') ON CONFLICT DO NOTHING`, [B]);
    const blocker = pg.newClient();
    await blocker.connect();
    try {
      // Hold the flip: just before it, a lock on the schedules table that its ROW EXCLUSIVE waits behind.
      const run = provisionSchedule({ companyId: B, name: "Raced", slug: "raced", creator: { loginId: "lca", name: "Company Admin" } }, {
        beforeFlip: async () => { await blocker.query(`BEGIN; LOCK TABLE yosched_dir.schedules IN SHARE MODE`); },
      });
      for (let i = 0; i < 600; i++) {
        const w = await q(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE 'LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE%'`);
        if (w.rowCount) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      const removal = C.removeCompanyAdmin(await actor("ladmin"), B, "lca"); // SHARE: queued behind the flip's ROW EXCLUSIVE
      await blocker.query(`COMMIT`);
      const made = await run;
      expect(await removal).toBe(true);
      expect((await q(`SELECT "loginId" FROM ${made.schemaName}.users`)).rows).toEqual([{ loginId: "lca" }]);
    } finally { await blocker.end(); }
  }, 60_000);
});
