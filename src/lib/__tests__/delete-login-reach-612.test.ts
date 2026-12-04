import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #612 S3b: removing a login that has no access left decides "no access" INSIDE the directory
// write, under its locks, from a fresh read. A copy of a schedule made ready a moment ago gives the
// login access, so the login and the copied access are kept (never a link to a deleted login).

const SB = "cschedb00000000000000000a";
let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const loginExists = async (id: string) => (await q(`SELECT 1 FROM yosched_dir.logins WHERE id = $1`, [id])).rowCount === 1;

beforeAll(async () => {
  pg = await startTestPg(["public", "s_b"]);
  await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt")
    SELECT $1, "companyId", 'b', 'B', 's_b', 'provisioning', now() FROM yosched_dir.schedules WHERE "schemaName" = 'public'`, [SB]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Admin', true, now()),
    ('lstaff', 'user-2@example.com', 'Staff', false, now()),
    ('lgone', 'user-3@example.com', 'Gone', false, now())`);
  await q(`INSERT INTO s_b.groups (id, name, "updatedAt") VALUES ('gb', 'Staff', now())`);
  await q(`INSERT INTO s_b.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('ub', 'Staff', 'gb', 'lstaff', true, now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

async function actor() {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = 'ladmin'`)).rows[0].sessionVersion as number;
  return { loginId: "ladmin", sv, ep: await getDirEpoch() };
}

describe("card #612 S3b: deleting a login rechecks its access under the lock", () => {
  it("a login with no access anywhere is deleted", async () => {
    const { deleteLogin } = await import("@/lib/directory/logins");
    expect(await deleteLogin(await actor(), "lgone")).toBe(true);
    expect(await loginExists("lgone")).toBe(false);
  });

  it("a copy made ready after the caller's check keeps the login and the copied access", async () => {
    const { deleteLogin, loginReach } = await import("@/lib/directory/logins");
    expect(await loginReach("lstaff")).toEqual([]); // the caller's check, before the copy is ready
    await q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE id = $1`, [SB]); // the copy becomes ready
    expect(await deleteLogin(await actor(), "lstaff")).toBe(false);
    expect(await loginExists("lstaff")).toBe(true);
    expect((await q(`SELECT "loginId", "isActive" FROM s_b.users WHERE id = 'ub'`)).rows[0]).toEqual({ loginId: "lstaff", isActive: true });
  });
});
