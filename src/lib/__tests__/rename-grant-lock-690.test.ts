import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { Client } from "pg";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #690 (code review of card #683): a company rename and a company-administrator grant by the same
// server administrator, one with no user row in any schedule (so no schedule row serializes them). The
// rename locked the company row, then the logins; the grant locked the logins, then its insert's foreign-key
// check wanted the company row: a deadlock, one of the two refused. Both now take the company row before
// the logins. The REAL helpers, on a REAL Postgres (a private embedded server; never the live database).

let pg: TestPg;
let main: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  main = (await q(`SELECT "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].companyId;
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now()),
    ('ltarget', 'user-2@example.com', 'Target', false, now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}

/** Wait until n other backends wait on a lock. */
async function waitForLockWaiters(n: number) {
  for (let i = 0; i < 200; i++) {
    const r = await q(`SELECT count(*)::int AS c FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid()`);
    if (r.rows[0].c >= n) return;
    await new Promise((res) => setTimeout(res, 25));
  }
  throw new Error(`fewer than ${n} lock waiters`);
}

describe("card #690: a company rename and a company-administrator grant don't deadlock", () => {
  it("the admin has no schedule user row; both finish", async () => {
    const { renameCompany } = await import("@/lib/directory/rename");
    const { addCompanyAdmin } = await import("@/lib/directory/company-admin");
    expect((await q(`SELECT count(*)::int AS c FROM public.users WHERE "loginId" = 'ladmin'`)).rows[0].c).toBe(0);
    const a = await actor();
    // A blocker stops the rename right after it holds the company row (at company_addresses).
    const blocker: Client = pg.newClient();
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(`LOCK TABLE yosched_dir."company_addresses" IN SHARE MODE`);
      const rename = renameCompany(a, { companyId: main, name: "Main Co", slug: "main-co" }).then(() => "ok", (e: unknown) => e);
      await waitForLockWaiters(1);
      const grant = addCompanyAdmin(a, main, "user-2@example.com").then(() => "ok", (e: unknown) => e);
      await waitForLockWaiters(2);
      await blocker.query("COMMIT");
      const [r1, r2] = await Promise.all([rename, grant]);
      expect([r1, r2]).toEqual(["ok", "ok"]);
    } finally {
      await blocker.end();
    }
    expect((await q(`SELECT slug, name FROM yosched_dir.companies WHERE id = $1`, [main])).rows[0]).toEqual({ slug: "main-co", name: "Main Co" });
    expect((await q(`SELECT count(*)::int AS c FROM yosched_dir.company_admins WHERE "companyId" = $1 AND "loginId" = 'ltarget'`, [main])).rows[0].c).toBe(1);
  }, 60_000);
});
