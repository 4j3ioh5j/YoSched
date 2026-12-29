import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1261 slice 4 on a REAL Postgres (a private embedded server; never the live database): March 2027 ends on
// Saturday 04-03. The run gives that Saturday and Sunday 04-04 to one person, the save keeps the two together, the
// April run keeps them and adds the Monday after, and Clear Auto of March removes both.

vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, session: { user: { id: "u", name: "The owner" } }, userId: "u", permissions: ["schedule:auto", "requests:view"], staffId: null, loginId: "l1", actor: { loginId: "l1", sv: 0, ep: "e" } }),
}));

const SAT = "2027-04-03", SUN = "2027-04-04", MON = "2027-04-05";
const MARCH = { startDate: "2027-02-21", endDate: SAT }, APRIL = { startDate: "2027-03-21", endDate: "2027-05-01" };
type Cell = { staffId: string; date: string; shiftTypeId: string };
let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
async function call(method: "POST" | "PUT" | "DELETE", body: unknown) {
  const mod = (await import("@/app/api/auto-schedule/route")) as unknown as Record<string, (r: NextRequest) => Promise<Response>>;
  const res = await inSchedule(() => mod[method]({ json: async () => body } as unknown as NextRequest));
  return { status: res.status, body: await res.json() };
}
const run = async (range: typeof MARCH): Promise<Cell[]> => (await call("POST", range)).body.suggestions.map((s: Cell) => ({ staffId: s.staffId, date: s.date, shiftTypeId: s.shiftTypeId }));
const saved = async (from: string, to = from): Promise<{ staffId: string; date: string; shift: string; source: string; autoMonth: string | null }[]> =>
  (await q(`SELECT "staffId", to_char(date, 'YYYY-MM-DD') AS date, "shiftTypeId" AS shift, source, "autoMonth" FROM public.assignments WHERE date >= $1 AND date <= $2 AND "shiftTypeId" <> 'off' ORDER BY date, "staffId"`, [from, to])).rows;
const put = (staffId: string, date: string, shift: string) =>
  q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES ($1, $2, $3, $4, 'manual', now()) ON CONFLICT ("staffId", date) DO UPDATE SET "shiftTypeId" = $4, source = 'manual', "autoMonth" = NULL`, [`${staffId}-${date}`, staffId, date, shift]);

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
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
  for (const t of ["assignments", "shift_minimum_targets", "required_followers", "staffing_requirements", "staff_eligible_shifts", "availability_rules", "staff", "employment_types", "shift_types", "pay_periods", "scheduling_preferences"]) await q(`DELETE FROM public.${t}`);
  await inSchedule(async () => {
    const { prisma } = await import("@/lib/prisma");
    await prisma.schedulingPreferences.create({ data: {} });
    for (let i = 0; i < 6; i++) {
      const d = (n: number) => new Date(Date.UTC(2027, 1, 21 + 14 * i + n));
      await prisma.payPeriod.create({ data: { startDate: d(0), endDate: d(13), targetHours: 80 } });
    }
    await prisma.shiftType.createMany({ data: [
      { id: "off", name: "Off", code: "X", defaultHours: 0, isOffShift: true, autoSchedulable: false, countsTowardFte: false },
      { id: "wknd", name: "Weekend", code: "WKND", defaultHours: 8, defaultHoursWeekend: 8, weekendPaired: true, schedulePriority: 10, autoSchedulable: true },
      { id: "adm", name: "Admin", code: "ADM", defaultHours: 8, autoSchedulable: false },
    ] });
    await prisma.employmentType.create({ data: { id: "ft", name: "Full time" } });
    for (const id of ["a", "b", "c"]) {
      await prisma.staff.create({ data: { id, name: id, initials: id.toUpperCase(), employmentTypeId: "ft", ftePercentage: 1 } });
      await prisma.staffEligibleShift.createMany({ data: ["wknd", "adm"].map((shiftTypeId) => ({ staffId: id, shiftTypeId })) });
      await prisma.availabilityRule.create({ data: { staffId: id, type: "available", strength: "rule", whenKind: "every", whenDays: [] } });
    }
    await prisma.staffingRequirement.createMany({ data: ["0", "6"].map((dayKey) => ({ shiftTypeId: "wknd", dayKey, minCount: 1, preferredCount: 1, maxCount: 1 })) });
    await prisma.requiredFollower.create({ data: { sourceShiftId: "wknd", followerShiftId: "adm", scope: "each_run", countsTowardTargets: false } });
  });
});

describe("saving and following up a closing weekend (card #1261)", () => {
  it("saves both days as March's, the April run keeps them and adds the Monday, and Clear Auto removes both", async () => {
    const cells = await run(MARCH);
    const who = cells.find((s) => s.date === SUN)!.staffId;
    expect(cells.filter((s) => s.date >= SAT && s.shiftTypeId === "wknd")).toEqual([{ staffId: who, date: SAT, shiftTypeId: "wknd" }, { staffId: who, date: SUN, shiftTypeId: "wknd" }]);
    expect((await call("PUT", { suggestions: cells, ...MARCH })).body.skipped).toEqual([]);
    const pair = [SAT, SUN].map((date) => ({ staffId: who, date, shift: "wknd", source: "auto", autoMonth: "2027-03" }));
    expect(await saved(SAT, SUN)).toEqual(pair);

    const april = await run(APRIL);
    expect(april.filter((s) => (s.date === SAT || s.date === SUN) && s.shiftTypeId === "wknd")).toEqual([]);
    expect(april).toContainEqual({ staffId: who, date: MON, shiftTypeId: "adm" });
    expect((await call("PUT", { suggestions: april, ...APRIL })).status).toBe(200);
    expect(await saved(SAT, SUN)).toEqual(pair);

    await call("DELETE", MARCH);
    expect(await saved(SAT, SUN)).toEqual([]);
  }, 60_000);

  it("saves neither day, says why, and saves the rest when the second day was filled in after the preview", async () => {
    const cells = await run(MARCH);
    const who = cells.find((s) => s.date === SUN)!.staffId;
    await put(who, SUN, "adm");
    const res = await call("PUT", { suggestions: cells, ...MARCH });
    expect(res.status).toBe(200);
    expect(res.body.skipped).toEqual([SAT, SUN].map((date) => ({ staffId: who, date, reason: "closing-weekend", shiftTypeId: "wknd", why: "already has something that day" })));
    expect(await saved(SAT, SUN)).toEqual([{ staffId: who, date: SUN, shift: "adm", source: "manual", autoMonth: null }]);
    expect((await saved("2027-03-01", "2027-04-02")).length).toBeGreaterThan(0);
  }, 60_000);

  it("saves neither day when a day changed after the preview puts the first over a hard maximum", async () => {
    // One a pay period: the weekend's two days are in different ones, so only the first is over.
    await inSchedule(async () => {
      const { prisma } = await import("@/lib/prisma");
      for (const staffId of ["a", "b", "c"]) await prisma.shiftMinimumTarget.create({ data: { staffId, shiftTypeId: "wknd", minCount: 0, maxCount: 1, window: "pay_period" } });
    });
    const cells = await run(MARCH), WED = "2027-03-31";
    const who = cells.find((s) => s.date === SUN)!.staffId;
    await put(who, WED, "wknd");
    const res = await call("PUT", { suggestions: cells.filter((s) => s.staffId !== who || s.date !== WED), ...MARCH });
    expect(res.body.skipped).toEqual([SAT, SUN].map((date) => ({ staffId: who, date, reason: "closing-weekend", shiftTypeId: "wknd", why: "at their most WKND" })));
    expect(await saved(SAT, SUN)).toEqual([]);
  }, 60_000);

  it("saves neither day when someone else was given the second day meanwhile", async () => {
    const cells = await run(MARCH);
    const who = cells.find((s) => s.date === SUN)!.staffId, other = ["a", "b", "c"].find((id) => id !== who)!;
    await put(other, SUN, "wknd");
    const res = await call("PUT", { suggestions: cells, ...MARCH });
    expect(res.body.skipped.map((s: { why: string }) => s.why)).toEqual(Array(2).fill("Max for WKND that day already reached"));
    expect(await saved(SAT, SUN)).toEqual([{ staffId: other, date: SUN, shift: "wknd", source: "manual", autoMonth: null }]);
  }, 60_000);
});
