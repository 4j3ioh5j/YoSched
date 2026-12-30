import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1261 on a REAL Postgres (a private embedded server; never the live database): the settings that share a
// shift out by FTE are saved, read back and handed to the auto-scheduler; "Count together with" is kept by id, so a
// rename keeps it; it can't name the shift itself or a missing one; and a shift named by another can't be deleted.

vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, session: { user: { id: "u", name: "The owner" } }, userId: "u", permissions: ["settings:view", "settings:edit"], staffId: null, loginId: "l1", actor: { loginId: "l1", sv: 0, ep: "e" } }),
}));

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
async function call(route: "shift-types" | "scheduling-preferences" | "shift-types/activation", method: "PUT" | "POST" | "DELETE", body: unknown) {
  const mod = (route === "shift-types" ? await import("@/app/api/settings/shift-types/route")
    : route === "scheduling-preferences" ? await import("@/app/api/settings/scheduling-preferences/route")
    : await import("@/app/api/settings/shift-types/activation/route")) as unknown as Record<string, (r: NextRequest) => Promise<Response>>;
  const res = await inSchedule(() => mod[method]({ json: async () => body } as unknown as NextRequest));
  return { status: res.status, body: await res.json() };
}
const row = async (id: string) => (await q(`SELECT code, "shareLimit", "shareWithShiftId", "shareRequestsOver", "pairedWeekendCount", "shareAllDays", "sharePreferredFirst", "shareFewDaysFirst", "shareExtraRequestsTie", "singleForHours", "ownRequestsOverNext" FROM public.shift_types WHERE id = $1`, [id])).rows[0];
const HOW = { shareAllDays: true, sharePreferredFirst: true, shareFewDaysFirst: true, shareExtraRequestsTie: true, singleForHours: true, ownRequestsOverNext: "auto" }; // cards #1266, #1303
const OFF = { shareLimit: false, shareWithShiftId: null, shareRequestsOver: true, pairedWeekendCount: 1, shareAllDays: false, sharePreferredFirst: false, shareFewDaysFirst: false, shareExtraRequestsTie: false, singleForHours: false, ownRequestsOverNext: "no" };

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
  await q(`DELETE FROM public.shift_types`);
  await q(`DELETE FROM public.scheduling_preferences`);
  await q(`INSERT INTO public.shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('a', 'Late', 'AAA', 8, now()), ('b', 'Night', 'BBB', 8, now()), ('c', 'Day', 'CCC', 8, now())`);
});

describe("sharing by FTE: the settings (card #1261)", () => {
  it("start off, are saved, and reach the auto-scheduler's input", async () => {
    expect(await row("a")).toEqual({ code: "AAA", ...OFF });
    const on = { shareLimit: true, shareWithShiftId: "b", shareRequestsOver: false, pairedWeekendCount: 2, ...HOW };
    expect((await call("shift-types", "PUT", { id: "a", ...on })).status).toBe(200);
    expect(await row("a")).toEqual({ code: "AAA", ...on });
    expect((await call("scheduling-preferences", "PUT", { requestsBeatWeekdays: true })).body).toMatchObject({ requestsBeatWeekdays: true });

    const { buildAutoScheduleInput } = await import("@/lib/build-auto-schedule-input");
    const input = await inSchedule(() => buildAutoScheduleInput("2027-03-01", "2027-03-31"));
    expect(input.shiftTypes.find((s) => s.id === "a")).toMatchObject(on);
    expect(input.shiftTypes.find((s) => s.id === "b")).toMatchObject(OFF);
    expect(input.schedulingPreferences.requestsBeatWeekdays).toBe(true);
  });

  it("requests just before and just after the range come separately, for the day-after setting only (card #1303)", async () => {
    const { buildAutoScheduleInput } = await import("@/lib/build-auto-schedule-input");
    const { prisma } = await import("@/lib/prisma");
    const { dates } = await inSchedule(() => buildAutoScheduleInput("2027-03-01", "2027-03-31"));
    const day = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000);
    const [first, last] = [dates[0], dates[dates.length - 1]];
    const staff = await inSchedule(() => prisma.staff.create({ data: { name: "Test Person", initials: "TP", employmentType: { create: { name: "Test type" } } } }));
    try {
      const asks = [["far", day(first, -2)], ["before", day(first, -1)], ["inside", day(first, 0)], ["after", day(last, 1)], ["later", day(last, 2)]] as const;
      for (const [id, d] of asks) await inSchedule(() => prisma.scheduleRequest.create({ data: { id, staffId: staff.id, kind: "REQUEST_SHIFT", shiftTypeIds: ["a"], startDate: d, endDate: d, status: "pending", source: "manual" } }));
      const input = await inSchedule(() => buildAutoScheduleInput("2027-03-01", "2027-03-31"));
      expect(input.edgeRequests!.map((r) => r.id).sort()).toEqual(["after", "before"]);
      expect(input.scheduleRequests!.map((r) => r.id)).toEqual(["inside"]);
    } finally {
      await inSchedule(() => prisma.staff.delete({ where: { id: staff.id } }));
    }
  });

  it("a rename, and a save that doesn't mention them, keep them", async () => {
    await call("shift-types", "PUT", { id: "a", shareLimit: true, shareWithShiftId: "b" });
    expect((await call("shift-types", "PUT", { id: "b", code: "NEWB" })).status).toBe(200);
    expect((await call("shift-types", "PUT", { id: "a", code: "NEWA" })).status).toBe(200);
    expect(await row("a")).toMatchObject({ code: "NEWA", shareLimit: true, shareWithShiftId: "b" });
  });

  it("refuses a link to the shift itself or to a missing shift, and bad values, and writes nothing", async () => {
    for (const bad of [{ shareWithShiftId: "a" }, { shareWithShiftId: "gone" }, { shareWithShiftId: "" }, { shareWithShiftId: 3 }, { shareLimit: "yes" }, { shareRequestsOver: null }, { pairedWeekendCount: 3 }, ...Object.keys(HOW).map((k) => ({ [k]: 1 }))]) {
      expect((await call("shift-types", "PUT", { id: "a", name: "Changed", ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    const { readActivationState } = await import("@/lib/shift-activation");
    const { prisma } = await import("@/lib/prisma");
    const state = await inSchedule(() => readActivationState(prisma, "a"));
    const activation = { id: "a", version: state!.version, autoSchedulable: true, eligibleStaffIds: [], defaultEmploymentTypeIds: [] };
    expect((await call("shift-types/activation", "POST", { ...activation, shift: { shareWithShiftId: "gone" } })).status).toBe(400);
    expect((await q(`SELECT name, "autoSchedulable" FROM public.shift_types WHERE id = 'a'`)).rows[0]).toEqual({ name: "Late", autoSchedulable: false });
    expect(await row("a")).toEqual({ code: "AAA", ...OFF });
    expect((await call("scheduling-preferences", "PUT", { requestsBeatWeekdays: "yes" })).status).toBe(400);
  });

  it("a shift another one is counted together with can't be deleted until the link is removed there", async () => {
    await call("shift-types", "PUT", { id: "a", shareWithShiftId: "b" });
    const refused = await call("shift-types", "DELETE", { id: "b" });
    expect(refused).toMatchObject({ status: 409, body: { error: "Cannot delete: AAA is counted together with BBB. Remove it there first.", reason: "share-linked" } });
    expect(await row("b")).toBeDefined();
    await call("shift-types", "PUT", { id: "a", shareWithShiftId: null });
    expect((await call("shift-types", "DELETE", { id: "b" })).status).toBe(200);
    expect(await row("b")).toBeUndefined();
  });

  it("undoing a delete brings the settings back, without a link to a shift that is gone by then", async () => {
    const old = { code: "AAA", name: "Late", shareLimit: true, shareRequestsOver: false, pairedWeekendCount: 2, ...HOW };
    expect((await call("shift-types", "DELETE", { id: "a" })).status).toBe(200);
    const back = await call("shift-types", "POST", { ...old, shareWithShiftId: "b" });
    expect(back.body).toMatchObject({ ...old, shareWithShiftId: "b" });
    await call("shift-types", "DELETE", { id: back.body.id });
    expect((await call("shift-types", "POST", { ...old, shareWithShiftId: "gone" })).body).toMatchObject({ ...old, shareWithShiftId: null });
  });
});
