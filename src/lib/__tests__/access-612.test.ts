import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #612 S4: giving and taking away access on the manage-access page (changeAccess), on a REAL
// Postgres (a private embedded server; never the live database). Two companies: the first one's
// schedule (public) and company B's schedule (s_b).

let pg: TestPg;
let main: string;
const B = "cbbbbbbbbbbbbbbbbbbbbbbbb";
const SB = "cschedb00000000000000000b";
let SMAIN: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const row = async (schema: string, loginId: string) =>
  (await q(`SELECT u."isActive", g.name grp FROM ${schema}.users u JOIN ${schema}.groups g ON g.id = u."groupId" WHERE u."loginId" = $1`, [loginId])).rows[0] ?? null;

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
    ('la1', 'user-4@example.com', 'Admin One', false, now()),
    ('la2', 'user-5@example.com', 'Admin Two', false, now())`);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca')`, [main]);
  for (const s of ["public", "s_b"]) {
    await q(`INSERT INTO ${s}.groups (id, name, permissions, "updatedAt") VALUES ('gadm', 'Admin', ARRAY['users:edit','users:view'], now()), ('gst', 'Staff', ARRAY[]::text[], now())`);
  }
  await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('uadm', 'Server Admin', 'gadm', 'ladmin', true, now())`);
  await q(`INSERT INTO s_b.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES
    ('ub1', 'Admin One', 'gadm', 'la1', true, now()), ('ub2', 'Admin Two', 'gadm', 'la2', true, now())`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null); // the real directory: both schedules
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);

async function actor(id: string) {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}

describe("card #612 S4: a company administrator gives and takes away access in their company", () => {
  it("a grant adds the row in the chosen group and records it; the login may now sign in", async () => {
    const { changeAccess } = await import("@/lib/directory/access");
    const L = await import("@/lib/directory/logins");
    expect(await L.loginMaySignIn("lx")).toBe(false);
    await changeAccess(await actor("lca"), { scheduleId: SMAIN, action: "grant", targetLoginId: "lx", groupId: "gst" });
    expect(await row("public", "lx")).toEqual({ isActive: true, grp: "Staff" });
    expect(await L.loginMaySignIn("lx")).toBe(true);
    const log = (await q(`SELECT "actorLoginId", "scheduleId", "targetLoginId", action, "groupName" FROM yosched_dir.access_log ORDER BY at DESC LIMIT 1`)).rows[0];
    expect(log).toEqual({ actorLoginId: "lca", scheduleId: SMAIN, targetLoginId: "lx", action: "grant", groupName: "Staff" });
  });

  it("a revoke makes the row inactive (kept, with its history); a grant later reactivates it in the new group", async () => {
    const { changeAccess } = await import("@/lib/directory/access");
    await changeAccess(await actor("lca"), { scheduleId: SMAIN, action: "revoke", targetLoginId: "lx" });
    expect(await row("public", "lx")).toEqual({ isActive: false, grp: "Staff" });
    await changeAccess(await actor("lca"), { scheduleId: SMAIN, action: "grant", targetLoginId: "lx", groupId: "gadm" });
    expect(await row("public", "lx")).toEqual({ isActive: true, grp: "Admin" });
    expect((await q(`SELECT count(*)::int n FROM public.users WHERE "loginId" = 'lx'`)).rows[0].n).toBe(1);
  });

  it("another company's schedule is refused, and nothing is written", async () => {
    const { changeAccess } = await import("@/lib/directory/access");
    const { NotCompanyAdminError } = await import("@/lib/directory/company-admin");
    await expect(changeAccess(await actor("lca"), { scheduleId: SB, action: "grant", targetLoginId: "lx", groupId: "gst" })).rejects.toBeInstanceOf(NotCompanyAdminError);
    expect(await row("s_b", "lx")).toBeNull();
  });

  it("a session that ended is refused", async () => {
    const { changeAccess } = await import("@/lib/directory/access");
    const { SessionEndedError } = await import("@/lib/directory/dir-write");
    const stale = { ...(await actor("lca")), sv: 999 };
    await expect(changeAccess(stale, { scheduleId: SMAIN, action: "revoke", targetLoginId: "lx" })).rejects.toBeInstanceOf(SessionEndedError);
    expect(await row("public", "lx")).toEqual({ isActive: true, grp: "Admin" });
  });

  it("a login deleted before the grant is refused (409), leaving no row naming it", async () => {
    const { changeAccess, AccessError } = await import("@/lib/directory/access");
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "updatedAt") VALUES ('lgone', 'user-6@example.com', 'Gone', now())`);
    await q(`DELETE FROM yosched_dir.logins WHERE id = 'lgone'`);
    const e = await changeAccess(await actor("ladmin"), { scheduleId: SB, action: "grant", targetLoginId: "lgone", groupId: "gst" }).catch((x) => x);
    expect(e).toBeInstanceOf(AccessError);
    expect((e as InstanceType<typeof AccessError>).status).toBe(409);
    expect(await row("s_b", "lgone")).toBeNull();
  });
});

describe("card #612 S4: the last schedule administrator stays", () => {
  it("revoking the last administrator is refused", async () => {
    const { changeAccess } = await import("@/lib/directory/access");
    const { AdminGuardError } = await import("@/lib/user-lifecycle");
    await changeAccess(await actor("ladmin"), { scheduleId: SB, action: "revoke", targetLoginId: "la2" });
    await expect(changeAccess(await actor("ladmin"), { scheduleId: SB, action: "revoke", targetLoginId: "la1" })).rejects.toBeInstanceOf(AdminGuardError);
    expect(await row("s_b", "la1")).toEqual({ isActive: true, grp: "Admin" });
    await changeAccess(await actor("ladmin"), { scheduleId: SB, action: "grant", targetLoginId: "la2", groupId: "gadm" });
  });

  it("two revokes at the same moment of the last two administrators: exactly one is refused (Codex WARNING, PLAN r2)", async () => {
    const { changeAccess } = await import("@/lib/directory/access");
    const { AdminGuardError } = await import("@/lib/user-lifecycle");
    const a = await actor("ladmin");
    const results = await Promise.allSettled([
      changeAccess(a, { scheduleId: SB, action: "revoke", targetLoginId: "la1" }),
      changeAccess(a, { scheduleId: SB, action: "revoke", targetLoginId: "la2" }),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const refused = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(refused).toHaveLength(1);
    expect(refused[0].reason).toBeInstanceOf(AdminGuardError);
    expect((await q(`SELECT count(*)::int n FROM s_b.users WHERE "isActive" AND "groupId" = 'gadm'`)).rows[0].n).toBe(1);
  });

  it("the guard's snapshot is read under the users table lock: a second transaction waits for the first", async () => {
    const holder = pg.newClient();
    await holder.connect();
    try {
      await holder.query(`BEGIN; LOCK TABLE s_b.users IN SHARE ROW EXCLUSIVE MODE`);
      const other = pg.newClient();
      await other.connect();
      try {
        await other.query(`SET lock_timeout = '300ms'`);
        await other.query(`BEGIN`);
        await expect(other.query(`LOCK TABLE s_b.users IN SHARE ROW EXCLUSIVE MODE`)).rejects.toThrow(/lock timeout/);
        await other.query(`ROLLBACK`);
        await expect(other.query(`UPDATE s_b.users SET "updatedAt" = now() WHERE id = 'ub1'`)).rejects.toThrow(/lock timeout/);
      } finally { await other.end(); }
      await holder.query(`ROLLBACK`);
    } finally { await holder.end(); }
  });
});

describe("card #612 S4: a role removal and a grant at the same moment (PLAN test 6)", () => {
  it("the removal holds the role row; the grant waits for it, then sees no role: refused, nothing written", async () => {
    const { changeAccess } = await import("@/lib/directory/access");
    const { NotCompanyAdminError } = await import("@/lib/directory/company-admin");
    const remover = pg.newClient();
    await remover.connect();
    try {
      await remover.query(`BEGIN`);
      await remover.query(`DELETE FROM yosched_dir.company_admins WHERE "companyId" = $1 AND "loginId" = 'lca'`, [main]);
      const grant = changeAccess(await actor("lca"), { scheduleId: SMAIN, action: "grant", targetLoginId: "la1", groupId: "gst" }).catch((e) => e);
      let waiting = false;
      for (let i = 0; i < 600 && !waiting; i++) {
        waiting = (await q(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE '%company_admins%FOR SHARE OF ca%'`)).rowCount! > 0;
        if (!waiting) await new Promise((r) => setTimeout(r, 50));
      }
      expect(waiting).toBe(true);
      await remover.query(`COMMIT`);
      expect(await grant).toBeInstanceOf(NotCompanyAdminError);
      expect(await row("public", "la1")).toBeNull();
    } finally {
      await remover.end();
      await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca') ON CONFLICT DO NOTHING`, [main]);
    }
  }, 60_000);
});

describe("card #612 S4: who writes company_admins (source)", () => {
  it("only company-admin.ts, deleteLogin, the logins restore and (card #686) the rebuild", async () => {
    const { readFileSync, readdirSync, statSync } = await import("node:fs");
    const path = await import("node:path");
    const hits: string[] = [];
    const walk = (d: string) => {
      for (const n of readdirSync(d)) {
        const p = path.join(d, n);
        if (statSync(p).isDirectory()) { if (n !== "__tests__" && n !== "generated") walk(p); continue; }
        if (!/\.(ts|tsx)$/.test(n) || n.endsWith(".generated.ts")) continue;
        const src = readFileSync(p, "utf8");
        if (/companyAdmin\.(create|upsert|update|updateMany|delete|deleteMany|createMany)\b|(INSERT INTO|DELETE FROM|UPDATE)\s+yosched_dir\."company_admins"/.test(src)) hits.push(p);
      }
    };
    walk("src");
    expect(hits.sort()).toEqual(["src/lib/backup/directory.ts", "src/lib/directory/company-admin.ts", "src/lib/directory/company-restore.ts", "src/lib/directory/erase.ts", "src/lib/directory/logins.ts", "src/lib/directory/rebuild.ts"]); // card #686: a rebuild re-applies the file's company administrators; card #719 2b: erasing a company removes its administrators; card #753 D2: a company restore puts back the file's administrators
  });
});
