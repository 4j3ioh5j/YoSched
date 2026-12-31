import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { NextRequest } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";
import { readCatalog, appliedMigrations, buildPayload, replaceAll, type Db } from "../backup/engine";
import { validatePayload, type BackupPayload } from "../backup/tables";

// Card #1327 on a REAL Postgres (a private embedded server; never the live database): allocated time is saved with the
// staff card, kept through a remove and its Undo and through a backup, and "what they actually worked" reads the schedule.

const auth = vi.hoisted(() => ({ permissions: [] as string[] }));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, session: { user: { id: "u" } }, userId: "u", permissions: auth.permissions, staffId: null, loginId: "l1", actor: { loginId: "l1", sv: 0, ep: "e" } }),
}));

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const stored = async () => (await q(`SELECT "staffId", "shiftTypeId", percent FROM public.staff_allocations ORDER BY "staffId", "shiftTypeId"`)).rows;
async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
type Handler = (r: NextRequest) => Promise<Response>;
const answer = async (res: Response) => ({ status: res.status, body: await res.json() });
/** Save the card as the page does: from the version of the list it holds. */
async function save(allocations: unknown, more: Record<string, unknown> = {}) {
  const { PUT } = await import("@/app/api/staff/route");
  const { ruleListVersion } = await import("@/lib/staff-rule-versions");
  const have = (await q(`SELECT "shiftTypeId", percent FROM public.staff_allocations WHERE "staffId" = 's1'`)).rows;
  const body = { id: "s1", allocations, ruleBases: { allocations: ruleListVersion("allocations", have) }, ...more };
  return answer(await inSchedule(() => (PUT as unknown as Handler)({ json: async () => body } as unknown as NextRequest)));
}
async function worked(id: string) {
  const { GET } = await import("@/app/api/staff/worked/route");
  return answer(await inSchedule(() => (GET as unknown as Handler)({ nextUrl: new URL(`http://x/api/staff/worked?id=${id}`) } as unknown as NextRequest)));
}
const migration = () => readFileSync(join(__dirname, "../../../prisma/migrations/20270114000000_unallocated_fte_1327/migration.sql"), "utf8");
const icu43 = { shiftTypeId: "icu", percent: 43 };

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  // The table and the column as the migration makes them, not as the test server's schema build does.
  await q(`DROP TABLE staff_allocations`);
  await q(`ALTER TABLE shift_types DROP COLUMN "distributeBy"`);
  await q(migration());
  await q(`INSERT INTO employment_types (id, name, "usesFtePercentage", "updatedAt") VALUES ('et', 'Full time', true, now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);
beforeEach(async () => {
  auth.permissions = ["staff:view", "staff:edit", "schedule:view"];
  await q(`DELETE FROM public.assignments`);
  await q(`DELETE FROM public.staff`);
  await q(`DELETE FROM public.shift_types`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "ftePercentage", "updatedAt") VALUES ('s1', 'One', 'S1', 'et', 0.8, now()), ('s2', 'Two', 'S2', 'et', 1, now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('icu', 'ICU', 'ICU', 8, now()), ('orc', 'Late', 'ORC', 8, now())`);
});

describe("card #1327: allocated time on a real database", () => {
  it("is saved, replaced and removed with the staff card; a refused list changes nothing else on it", async () => {
    const saved = await save([icu43]);
    expect([saved.status, saved.body.allocations]).toEqual([200, [expect.objectContaining(icu43)]]);
    expect(await stored()).toEqual([{ staffId: "s1", ...icu43 }]);
    expect((await save([{ shiftTypeId: "icu", percent: 58.3333 }, { shiftTypeId: "orc", percent: 41.6667 }])).status).toBe(200);
    expect(await stored()).toHaveLength(2);

    await q(`UPDATE public.shift_types SET "shareLimit" = true, "distributeBy" = 'unallocated' WHERE id = 'orc'`);
    const refused = await save([{ shiftTypeId: "orc", percent: 10 }], { name: "Renamed" });
    expect(refused).toMatchObject({ status: 409, body: { reason: "allocation", error: expect.stringContaining("ORC is distributed by unallocated FTE") } });
    expect([(await stored()).length, (await q(`SELECT name FROM public.staff WHERE id = 's1'`)).rows[0].name]).toEqual([2, "One"]);
    expect((await save([])).status).toBe(200);
    expect(await stored()).toEqual([]);
  }, 60_000);

  it("the table itself refuses a percentage outside 0 to 100, and goes with a deleted shift", async () => {
    for (const bad of [0, 100.1]) await expect(q(`INSERT INTO staff_allocations (id, "staffId", "shiftTypeId", percent) VALUES ('x', 's1', 'icu', $1)`, [bad])).rejects.toThrow(/staff_allocations_percent_check/);
    await save([icu43]);
    await q(`DELETE FROM public.shift_types WHERE id = 'icu'`);
    expect(await stored()).toEqual([]);
  }, 60_000);

  it("a save waits for a shift that is starting to be distributed by unallocated FTE, then is refused", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { lockShiftDistribution } = await import("@/lib/shift-distribution");
    let go = () => {};
    const held = new Promise<void>((r) => { go = r; });
    let locked = () => {};
    const isLocked = new Promise<void>((r) => { locked = r; });
    const other = inSchedule(() => prisma.$transaction(async (tx) => {
      await lockShiftDistribution(tx);
      locked();
      await held;
      await tx.shiftType.update({ where: { id: "icu" }, data: { shareLimit: true, distributeBy: "unallocated" } });
    }, { timeout: 20_000 }));
    await isLocked;
    const mine = save([icu43]);
    try {
      await vi.waitFor(async () => expect((await q(`SELECT count(*)::int n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)).rows[0].n).toBe(1), { timeout: 4_000 });
    } finally {
      go();
    }
    await other;
    expect((await mine).status).toBe(409);
    expect(await stored()).toEqual([]);
  }, 60_000);

  it("comes back with Undo of a removed person", async () => {
    await save([icu43]);
    const { removeStaff, restoreStaff } = await import("@/lib/staff-removal");
    const { prisma } = await import("@/lib/prisma");
    const gone = await inSchedule(() => prisma.$transaction((tx) => removeStaff(tx, "s1")));
    expect(await stored()).toEqual([]);
    await inSchedule(() => prisma.$transaction((tx) => restoreStaff(tx, (gone as { removalId: string }).removalId)));
    expect(await stored()).toEqual([{ staffId: "s1", ...icu43 }]);
  }, 60_000);

  it("is in a backup and restored from it; an older file without it restores to none, on the department's setting", async () => {
    await save([icu43]);
    await q(`UPDATE public.shift_types SET "shareLimit" = true, "distributeBy" = 'unallocated' WHERE id = 'orc'`);
    const db = { query: async (sql: string, ...p: unknown[]) => (await q(sql, p)).rows, exec: async (sql: string, ...p: unknown[]) => { await q(sql, p); } } as unknown as Db;
    const catalog = await readCatalog(db);
    const migrations = await appliedMigrations(db);
    const secrets = { reveal: (s: string) => s, protect: (s: string) => s };
    const made = await buildPayload(db, catalog, migrations, secrets, { appVersion: "0.781.0", createdAt: "2026-12-31T00:00:00Z" });
    const restore = async (p: BackupPayload) => {
      validatePayload(p, catalog, migrations);
      await q("BEGIN");
      try { await replaceAll(db, catalog, p, secrets, async () => {}); await q("COMMIT"); } catch (e) { await q("ROLLBACK"); throw e; }
    };
    const basis = async () => (await q(`SELECT "distributeBy" FROM public.shift_types WHERE id = 'orc'`)).rows[0].distributeBy;
    await save([{ shiftTypeId: "icu", percent: 10 }]);
    await q(`UPDATE public.shift_types SET "distributeBy" = 'total' WHERE id = 'orc'`);
    await restore(made);
    expect([await stored(), await basis()]).toEqual([[{ staffId: "s1", ...icu43 }], "unallocated"]);

    const old = structuredClone(made);
    delete old.tables.staff_allocations;
    delete old.counts.staff_allocations;
    for (const r of old.tables.shift_types) delete r.distributeBy;
    await restore(old);
    expect([await stored(), await basis()]).toEqual([[], null]);
  }, 60_000);
});

describe("card #1327: GET /api/staff/worked", () => {
  afterEach(() => { vi.useRealTimers(); });
  it("counts this person's last 12 months up to yesterday in the schedule's time zone, and needs both permissions", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-06-03T03:00:00Z") }); // still Tue June 2 in Los Angeles
    const at: [string, string, string][] = [
      ["s1", "icu", "2026-06-01"], ["s1", "icu", "2026-05-04"], ["s1", "orc", "2025-06-03"], // counted
      ["s1", "orc", "2026-06-02"], ["s1", "orc", "2026-06-08"], ["s1", "icu", "2025-05-30"], ["s2", "orc", "2026-06-01"],
    ];
    for (const [i, [staff, shift, day]] of at.entries()) await q(`INSERT INTO assignments (id, "staffId", date, "shiftTypeId", "updatedAt") VALUES ($1, $2, $3, $4, now())`, [`a${i}`, staff, day, shift]);
    await q(`DELETE FROM public.scheduling_preferences`);
    await q(`INSERT INTO public.scheduling_preferences (id, "timeZone") VALUES ('default', 'America/Los_Angeles')`);
    expect(await worked("s1")).toEqual({ status: 200, body: { days: 3, byShift: [{ shiftTypeId: "icu", days: 2 }, { shiftTypeId: "orc", days: 1 }] } });
    await q(`UPDATE public.scheduling_preferences SET "timeZone" = 'UTC'`); // June 3 there: June 2 is over
    expect((await worked("s1")).body.days).toBe(4);
    expect((await worked("gone")).status).toBe(404);
    auth.permissions = ["staff:view"];
    expect((await worked("s1")).status).toBe(403);
  }, 60_000);
});
