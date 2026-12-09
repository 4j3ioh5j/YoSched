import { describe, it, expect } from "vitest";
import { autoSchedule, type AutoScheduleInput, type AutoScheduleResult } from "../auto-scheduler";
import { whenToColumns, legacyPatternToWhen } from "../recurrence";
import { withDayCaps, type TestShift } from "./test-day-caps";

// Card #857 (review #5796 follow-up): the repair steps rank the gap between spacing groups FIRST and the
// spacing within a group second, as two keys (card #854). Each month below was found by reversing that
// order in ONE step and searching small random months for a run that changes; each test pins the cells
// the real order gives, so reversing the order in its step turns it red:
//   - the joint day swaps of a spread shift   ([.., Δmixed, Δsame, ..] key)
//   - the pay-period hours repair             (its `spread` tie-break)
//   - the compound repair searches            (evenSpread's `spread`)

const W = ["2025-05-12", "2025-05-13", "2025-05-14", "2025-05-15", "2025-05-16", "2025-05-19", "2025-05-20", "2025-05-21", "2025-05-22", "2025-05-23"];
const wEvery = (d: number) => whenToColumns(legacyPatternToWhen({ dayOfWeek: d, pattern: "every" }));
const shift = (id: string, code: string, o: Partial<TestShift> = {}): TestShift => ({
  id, code, name: code, defaultHours: 8, defaultHoursWeekend: 0, defaultHoursHoliday: 0,
  countsTowardFte: true, countsAsHolidayWork: true, isLeave: false, isOffShift: false, isFillShift: false,
  sortOrder: 0, schedulePriority: null, weekendPaired: false, holidayWeekendPaired: false,
  ignoresWorkingDays: false, category: "clinical", autoSchedulable: true, ...o,
});

type Spec = {
  staff: [id: string, fte: number, weekdays: string][];
  groups: { orc: string; orl: string; call: string };
  orcEven?: boolean;
  callAuto?: boolean; // CALL is auto-scheduled (priority 22) as well as placed by hand
  reqs: { orl: string; orc: string; call?: string }; // weekday keys with one of the shift required
  manualCalls: string[]; // "<staff><day of May>"
  history?: string[]; // ORC in April: "<staff><MM-DD>"
  gap: number;
  radius?: number;
};

function input(s: Spec, o: Partial<AutoScheduleInput> = {}): AutoScheduleInput {
  const OFF = shift("st-off", "X", { isOffShift: true, countsTowardFte: false, autoSchedulable: false });
  const OR = shift("st-or", "OR", { schedulePriority: 30, isFillShift: true });
  const ORL = shift("st-orl", "ORL", { defaultHours: 12, schedulePriority: 25, spreadOverMonth: true, spreadGroup: s.groups.orl, maxPerDay: 1 });
  const ORC = shift("st-orc", "ORC", { defaultHours: 16, schedulePriority: 20, spreadOverMonth: true, spreadGroup: s.groups.orc, maxPerDay: 1, evenAcrossMonths: !!s.orcEven });
  const CALL = shift("st-call", "CALL", { defaultHours: 8, schedulePriority: s.callAuto ? 22 : null, spreadOverMonth: true, spreadGroup: s.groups.call, maxPerDay: 1 });
  const req = (st: string, code: string, keys = "") => keys.split("").map((dayKey) => ({ shiftTypeId: st, shiftCode: code, dayKey, minCount: 1, preferredCount: 1, maxCount: 1 }));
  return withDayCaps({
    dates: W,
    staff: s.staff.map(([id, fte, days]) => ({
      id, initials: id.toUpperCase(), ftePercentage: fte, fixedHoursPerPp: null, inFairness: true,
      eligibleShiftTypeIds: ["st-or", "st-off", "st-orc", "st-orl", "st-call"],
      availabilityRules: days.split("").map((d) => ({ type: "available" as const, strength: "rule" as const, ...wEvery(Number(d)) })),
      isActive: true, isAutoScheduled: true, specialQualifications: [],
    })),
    shiftTypes: [OR, OFF, ORC, ORL, CALL],
    existingAssignments: s.manualCalls.map((c) => ({ staffId: c[0], date: `2025-05-${c.slice(1)}`, shiftTypeId: "st-call", code: "CALL", isLocked: false, source: "manual" })),
    payPeriods: [{ startDate: "2025-05-11", endDate: "2025-05-24", targetHours: 80 }],
    holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [], dayPreferences: [],
    historicalAssignments: (s.history ?? []).map((h) => ({ staffId: h[0], date: `2025-${h.slice(1)}`, shiftTypeId: "st-orc", code: "ORC" })),
    staffingRequirements: [...req("st-orl", "ORL", s.reqs.orl), ...req("st-orc", "ORC", s.reqs.orc), ...req("st-call", "CALL", s.reqs.call)],
    schedulingPreferences: {
      prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2, fourDayWeekendWeight: 3,
      spreadMixGapDays: s.gap, spreadRadiusDays: s.radius,
    },
    equityFactors: [], followRules: [],
    ...o,
  } as AutoScheduleInput);
}
const cells = (r: AutoScheduleResult) => r.suggestions.map((x) => `${x.staffId}${x.date.slice(8)} ${x.code}`).sort();

describe("the repair steps rank the gap between spacing groups before the spacing within a group (card #857)", () => {
  it("the joint day swaps of a spread shift", () => {
    // ORL in Main; ORC and CALL share group C; a gap of 2 between groups.
    const s: Spec = {
      staff: [["a", 0.6, "12345"], ["b", 0.9, "12345"], ["c", 0.6, "125"], ["d", 1, "12345"]],
      groups: { orc: "C", orl: "", call: "C" }, callAuto: true,
      reqs: { orl: "1345", orc: "15", call: "23" }, manualCalls: ["c15"], gap: 2, radius: 7,
    };
    const r = cells(autoSchedule(input(s)));
    expect(r).toEqual(expect.arrayContaining(["d14 ORL", "a15 ORL"]));
    expect(r).not.toEqual(expect.arrayContaining(["d15 ORL"]));
    expect(r).not.toEqual(expect.arrayContaining(["a14 ORL"]));
  });

  it("the pay-period hours repair", () => {
    // ORC (even across months), ORL and CALL each in a group of its own; a gap of 2.
    const s: Spec = {
      staff: [["a", 0.9, "234"], ["b", 1, "125"], ["c", 0.8, "234"], ["d", 1, "12345"], ["e", 1, "12345"]],
      groups: { orc: "O", orl: "L", call: "C" }, orcEven: true, callAuto: true,
      reqs: { orl: "1235", orc: "245", call: "145" }, manualCalls: ["e15", "a23"],
      history: ["a04-13", "b04-15", "b04-14", "d04-16", "d04-23", "e04-24"], gap: 2,
    };
    const r = cells(autoSchedule(input(s)));
    expect(r).toEqual(expect.arrayContaining(["b16 ORL", "d16 CALL", "d21 ORL", "c21 OR"]));
    expect(r).not.toEqual(expect.arrayContaining(["b16 CALL"]));
    expect(r).not.toEqual(expect.arrayContaining(["d16 ORL"]));
  });

  it("the compound repair searches", () => {
    // ORC in group L, ORL in Main, CALL (by hand only) in group C; a gap of 4.
    const s: Spec = {
      staff: [["a", 1, "134"], ["b", 0.9, "1245"], ["c", 0.8, "2345"]],
      groups: { orc: "L", orl: "", call: "C" },
      reqs: { orl: "12345", orc: "125" }, manualCalls: ["b16", "b15", "c23", "c19"], gap: 4, radius: 7,
    };
    const r = cells(autoSchedule(input(s)));
    expect(r).toEqual(expect.arrayContaining(["b20 ORL", "c20 ORC"]));
    expect(r).not.toEqual(expect.arrayContaining(["b20 ORC"]));
    expect(r).not.toEqual(expect.arrayContaining(["c20 ORL"]));
    const without = cells(autoSchedule(input(s, { skipCompoundRepairForTest: true })));
    expect(without).not.toEqual(r);
  });
});
