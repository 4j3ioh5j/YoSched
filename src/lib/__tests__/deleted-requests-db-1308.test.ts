import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1308 on a REAL Postgres (a private embedded server; never the live database): the table the
// migration makes, the real transactions of delete and restore, and the locks when two of them meet.

vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, userId: "u1", permissions: ["schedule:edit", "requests:view"], staffId: null, session: { user: { id: "u1" } } }),
}));

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const ids = async (table: string) => (await q(`SELECT id FROM public.${table} ORDER BY id`)).rows.map((r) => r.id);

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  return runInScheduleId(SID, fn);
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
async function del(id: string): Promise<Response> {
  const { DELETE } = await import("@/app/api/requests/[id]/route");
  return inSchedule(() => DELETE(new Request(`http://x/api/requests/${id}`, { method: "DELETE" }) as never, ctx(id)));
}
async function restore(id: string, deletionId: string): Promise<Response> {
  const { PUT } = await import("@/app/api/requests/[id]/restore/route");
  return inSchedule(() => PUT(new Request(`http://x/api/requests/${id}/restore`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ fromDeleted: deletionId }) }) as never, ctx(id)));
}
const deletionIdOf = async (id: string) => (await q(`SELECT "deletionId" FROM public.deleted_requests WHERE id = $1`, [id])).rows[0]?.deletionId as string;

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  // The table as the migration makes it, not as the test server's schema build does.
  await q(`DROP TABLE deleted_requests`);
  await q(readFileSync(join(__dirname, "../../../prisma/migrations/20270113000000_deleted_requests_1308/migration.sql"), "utf8"));
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "isLeave", "updatedAt") VALUES ('al', 'Leave', 'AL', 8, true, now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);
beforeEach(async () => {
  await q(`DELETE FROM public.staff`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('s1', 'One', 'S1', 'et', now())`);
  await q(`INSERT INTO schedule_requests (id, "staffId", "startDate", "endDate", kind, "leaveShiftTypeId", "offStrategyOrder", notes, "receivedAt", "updatedAt") VALUES ('r1', 's1', '2099-03-02', '2099-03-04', 'LEAVE', 'al', '{}', 'trip', '2027-01-02T03:04:05Z', now())`);
});

describe("card #1308 on a real database", () => {
  it("delete, restore, delete again: always in exactly one table, with the same content", async () => {
    const before = (await q(`SELECT * FROM public.schedule_requests`)).rows[0];
    expect((await del("r1")).status).toBe(200);
    expect([await ids("schedule_requests"), await ids("deleted_requests")]).toEqual([[], ["r1"]]);
    const first = await deletionIdOf("r1");
    expect((await restore("r1", first)).status).toBe(201);
    expect([await ids("schedule_requests"), await ids("deleted_requests")]).toEqual([["r1"], []]);
    delete before.updatedAt;
    expect((await q(`SELECT * FROM public.schedule_requests`)).rows[0]).toMatchObject(before);
    expect((await del("r1")).status).toBe(200);
    expect([await ids("schedule_requests"), await ids("deleted_requests")]).toEqual([[], ["r1"]]);
    expect(await deletionIdOf("r1")).not.toBe(first);
  }, 60_000);

  it("two restores at once give one request: one succeeds, the other is refused", async () => {
    await del("r1");
    const id = await deletionIdOf("r1");
    const statuses = (await Promise.all([restore("r1", id), restore("r1", id)])).map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409]);
    expect([await ids("schedule_requests"), await ids("deleted_requests")]).toEqual([["r1"], []]);
  }, 60_000);

  it("a delete and the removal of the person at the same time both finish, without a deadlock", async () => {
    const { removeStaff } = await import("@/lib/staff-removal");
    const { prisma } = await import("@/lib/prisma");
    const { gateFor } = await import("@/lib/write-gate");
    for (let i = 0; i < 10; i++) {
      const id = `x${i}`;
      await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ($1, $1, $1, 'et', now())`, [id]);
      for (const n of [0, 1, 2]) await q(`INSERT INTO schedule_requests (id, "staffId", "startDate", "endDate", kind, "updatedAt") VALUES ($1, $2, '2099-03-02', '2099-03-02', 'OFF', now())`, [`${id}-${n}`, id]);
      const [removal, ...deletes] = await Promise.all([
        gateFor(SID).shared(() => inSchedule(() => prisma.$transaction((tx) => removeStaff(tx, id), { timeout: 20_000 }))),
        ...[0, 1, 2].map((n) => del(`${id}-${n}`)),
      ]);
      expect(removal).toBeTruthy();
      for (const d of deletes) expect([200, 404]).toContain(d.status);
      expect((await q(`SELECT count(*)::int n FROM public.staff WHERE id = $1`, [id])).rows[0].n).toBe(0);
      expect((await q(`SELECT count(*)::int n FROM public.deleted_requests WHERE "staffId" = $1`, [id])).rows[0].n).toBe(0);
    }
  }, 60_000);
});
