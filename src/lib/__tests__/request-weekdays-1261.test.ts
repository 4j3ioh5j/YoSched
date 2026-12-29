import { describe, expect, it } from "vitest";
import { autoSchedule, type AutoScheduleInput, type ScheduleStaff } from "../auto-scheduler";
import { availableForShift, type AvailabilityRule } from "../availability";
import { legacyPatternToWhen, whenToColumns } from "../recurrence";
import { decideApproval } from "../request-approval-outcome";
import type { ScheduleRequestData } from "../schedule-requests";
import { withDayCaps, type TestShift } from "./test-day-caps";

// Card #1261 slice 3: "A request can use a day outside the person's usual weekdays". June 2, 2025 is a Monday; AB
// works Monday to Thursday and asks for a shift on Friday the 6th.
const FRI = "2025-06-06", THU = "2025-06-05";
const WEEK = ["2025-06-02", "2025-06-03", "2025-06-04", THU, FRI];
const PP = { startDate: "2025-06-01", endDate: "2025-06-14", targetHours: 0 };
const on = (dows: number[], o: Partial<AvailabilityRule> = {}, pattern = "every"): AvailabilityRule[] =>
  dows.map((d) => ({ type: "available", strength: "rule", ...whenToColumns(legacyPatternToWhen({ dayOfWeek: d, pattern })), ...o }));
const MON_THU = on([1, 2, 3, 4]);
const staff = (id: string, rules: AvailabilityRule[], o: Partial<ScheduleStaff> = {}): ScheduleStaff => ({
  id, initials: id.toUpperCase(), ftePercentage: 1, fixedHoursPerPp: null, inFairness: true, eligibleShiftTypeIds: ["call", "off", "al"],
  availabilityRules: rules, isActive: true, isAutoScheduled: true, specialQualifications: [], ...o,
});
const shift = (id: string, o: Partial<TestShift> = {}): TestShift => ({
  id, code: id.toUpperCase(), name: id, defaultHours: 8, defaultHoursWeekend: 0, defaultHoursHoliday: 0,
  countsTowardFte: false, countsAsHolidayWork: true, isLeave: false, isOffShift: false, isFillShift: false,
  sortOrder: 0, schedulePriority: null, weekendPaired: false, holidayWeekendPaired: false,
  ignoresWorkingDays: false, category: "clinical", autoSchedulable: true, ...o,
});
const SHIFTS = [shift("off", { isOffShift: true, autoSchedulable: false }), shift("al", { isLeave: true, autoSchedulable: false }), shift("call")];
const ask = (o: Partial<ScheduleRequestData> = {}): ScheduleRequestData => ({
  id: "r1", staffId: "ab", startDate: FRI, endDate: FRI, kind: "REQUEST_SHIFT", shiftTypeIds: ["call"], leaveShiftTypeId: null,
  strength: "hard", status: "approved", ...o,
});
const input = (beats: boolean, o: Partial<AutoScheduleInput> = {}): AutoScheduleInput => withDayCaps({
  dates: WEEK, staff: [staff("ab", MON_THU)], shiftTypes: SHIFTS, existingAssignments: [], payPeriods: [PP], holidays: [], desirabilityWeights: [],
  standingCommitments: [], staffOverrides: [], dayPreferences: [], historicalAssignments: [], staffingRequirements: [], equityFactors: [], followRules: [],
  schedulingPreferences: {
    prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2,
    fourDayWeekendWeight: 3, pendingRequestMode: "full", requestsBeatWeekdays: beats,
  },
  scheduleRequests: [ask()], ...o,
});
const friday = (i: AutoScheduleInput) => autoSchedule(i).suggestions.find((s) => s.staffId === "ab" && s.date === FRI)?.shiftTypeId;

describe("a request beats the person's usual weekdays (card #1261)", () => {
  it.each(["approved", "pending"] as const)("an %s request is placed with the setting on, and refused with it off", (status) => {
    const scheduleRequests = [ask({ status })];
    expect(friday(input(true, { scheduleRequests }))).toBe("call");
    expect(friday(input(false, { scheduleRequests }))).not.toBe("call");
  });

  it("only the shift that was asked for: the day opens for nothing else", () => {
    const other = shift("other", { schedulePriority: 1 });
    const i = input(true, {
      shiftTypes: [...SHIFTS, other], staff: [staff("ab", MON_THU, { eligibleShiftTypeIds: ["other", "off"] })],
      staffingRequirements: [{ shiftTypeId: "other", shiftCode: "OTHER", dayKey: "5", minCount: 1, preferredCount: 1, maxCount: 1 }],
    });
    expect(friday(i)).not.toBe("other");
  });

  it("leave and follow rules still refuse it", () => {
    const leave = ask({ id: "r2", kind: "LEAVE", shiftTypeIds: [], leaveShiftTypeId: "al" });
    expect(friday(input(true, { scheduleRequests: [ask(), leave] }))).not.toBe("call");
    const existingAssignments = [{ staffId: "ab", date: THU, shiftTypeId: "call", code: "CALL", isLocked: true, source: "manual" }];
    const followRules = [{ sourceShiftId: "call", allowedShiftId: null, allowOffShifts: true, mode: "allow" }];
    expect(friday(input(true, { existingAssignments }))).toBe("call"); // control: Thursday's cell alone doesn't stop it
    expect(friday(input(true, { existingAssignments, followRules }))).not.toBe("call");
  });

  it("approving one follows the setting too", () => {
    const decide = (beats: boolean) => decideApproval(input(beats, { scheduleRequests: [] }),
      { id: "r1", staffId: "ab", kind: "REQUEST_SHIFT", shiftTypeIds: ["call"], leaveShiftTypeId: null, startDate: FRI, endDate: FRI, strength: "hard" }, "call", "resolve-pp", []);
    expect(decide(true)).toMatchObject({ ok: true });
    expect(decide(false)).toMatchObject({ ok: false });
  });

  it("skips only the plain every-week rules", () => {
    const asked = (rules: AvailabilityRule[], otherWorks = false) => availableForShift(rules, FRI, [PP], () => otherWorks, true);
    expect(asked(MON_THU)).toBe(true);
    expect(asked([...MON_THU, ...on([5], { type: "unavailable" })])).toBe(true);
    // Fridays in the pay period's second week only: the 6th is in the first.
    expect(asked([...MON_THU, ...on([5], {}, "pp_week_2")])).toBe(false);
    expect(asked([...MON_THU, ...on([5], { type: "unavailable" }, "pp_week_1")])).toBe(false);
    // Fridays only while someone else works.
    const withCd = [...MON_THU, ...on([5], { conditionStaffId: "cd", conditionType: "working" })];
    expect([asked(withCd, false), asked(withCd, true)]).toEqual([false, true]);
  });
});
