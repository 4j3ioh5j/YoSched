import { describe, it, expect } from "vitest";
import { autoSchedule, type AutoScheduleInput, type AutoScheduleResult, type ScheduleStaff } from "../auto-scheduler";
import { whenToColumns, legacyPatternToWhen } from "../recurrence";
import { withDayCaps, type TestShift } from "./test-day-caps";

// Card #648 slice 6: a file value waiting on the schedule ("Prefer the file's value") is a soft
// tie-break where the engine weighs soft requests, and nothing more: it never protects a day from
// the even-staffing move (a request does), never counts as a request, and never moves a locked cell.

const wEvery = (d: number) => whenToColumns(legacyPatternToWhen({ dayOfWeek: d, pattern: "every" }));
const avail = (days: number[]) => days.map((d) => ({ type: "available" as const, strength: "rule" as const, ...wEvery(d) }));
const shift = (id: string, code: string, o: Partial<TestShift> = {}): TestShift => ({
  id, code, name: code, defaultHours: 8, defaultHoursWeekend: 0, defaultHoursHoliday: 0,
  countsTowardFte: true, countsAsHolidayWork: true, isLeave: false, isOffShift: false, isFillShift: false,
  sortOrder: 0, schedulePriority: null, weekendPaired: false, holidayWeekendPaired: false,
  ignoresWorkingDays: false, category: "clinical", autoSchedulable: true, ...o,
});
const OR = shift("st-or", "OR", { schedulePriority: 30, isFillShift: true });
const OFF = shift("st-off", "X", { isOffShift: true, countsTowardFte: false, autoSchedulable: false });
const ORC = shift("st-orc", "ORC", { defaultHours: 16, schedulePriority: 20 });
const ADM = shift("st-adm", "ADM");
const PREFS = { prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2, fourDayWeekendWeight: 3 };
const WEEK = ["2025-05-12", "2025-05-13", "2025-05-14", "2025-05-15", "2025-05-16"]; // Mon … Fri
const TUE = WEEK[1];
const cellOf = (r: AutoScheduleResult, staffId: string, date: string) =>
  r.suggestions.filter((s) => s.staffId === staffId && s.date === date).map((s) => s.code).pop();

describe("a file value picks between equals (card #648 slice 6)", () => {
  const staff = (id: string, initials: string): ScheduleStaff => ({
    id, initials, ftePercentage: 1, fixedHoursPerPp: null, inFairness: true,
    eligibleShiftTypeIds: ["st-or", "st-off", "st-orc"], availabilityRules: avail([1, 2, 3, 4, 5]),
    isActive: true, isAutoScheduled: true, specialQualifications: [],
  });
  const input = (o: Partial<AutoScheduleInput> = {}): AutoScheduleInput => withDayCaps({
    dates: WEEK, staff: [staff("ab", "AB"), staff("cd", "CD")], shiftTypes: [OR, OFF, ORC],
    existingAssignments: [], payPeriods: [{ startDate: "2025-05-11", endDate: "2025-05-24", targetHours: 80 }],
    holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [], dayPreferences: [],
    historicalAssignments: [], schedulingPreferences: PREFS, equityFactors: [], followRules: [],
    staffingRequirements: [{ shiftTypeId: "st-orc", shiftCode: "ORC", dayKey: "2", minCount: 1, preferredCount: 1, maxCount: 1 }],
    ...o,
  });
  const orcOn = (r: AutoScheduleResult) => r.suggestions.filter((s) => s.date === TUE && s.shiftTypeId === "st-orc").map((s) => s.staffId);

  it("control: AB (listed first) takes Tuesday's ORC", () => {
    expect(orcOn(autoSchedule(input()))).toEqual(["ab"]);
  });

  it("the file puts CD on Tuesday's ORC: CD takes it", () => {
    expect(orcOn(autoSchedule(input({ fileProposals: [{ staffId: "cd", date: TUE, shiftTypeId: "st-orc" }] })))).toEqual(["cd"]);
  });

  it("the file says AB works no shift on Tuesday: CD takes it", () => {
    expect(orcOn(autoSchedule(input({ fileProposals: [{ staffId: "ab", date: TUE, shiftTypeId: null }] })))).toEqual(["cd"]);
  });

  it("a locked cell stays as it is", () => {
    const locked = [{ staffId: "ab", date: TUE, shiftTypeId: "st-orc", code: "ORC", isLocked: true, source: "manual" }];
    const r = autoSchedule(input({ existingAssignments: locked as never, fileProposals: [{ staffId: "cd", date: TUE, shiftTypeId: "st-orc" }] }));
    expect(orcOn(r).filter((id) => id === "cd")).toEqual([]);
  });

  it("never counts as a request, and the builder's notes reach the warnings", () => {
    const r = autoSchedule(input({ fileProposals: [{ staffId: "cd", date: TUE, shiftTypeId: "st-orc" }], inputNotes: ["File values preferred: 1."] }));
    expect(r.quality.breakdown.requestsDenied).toBe(0);
    expect(r.warnings).toContain("File values preferred: 1.");
  });
});

describe("a file value never protects a day from the even-staffing move (card #648 slice 6)", () => {
  const person = (id: string): ScheduleStaff => ({
    id, initials: id.toUpperCase(), ftePercentage: 0.6, fixedHoursPerPp: null, inFairness: true,
    eligibleShiftTypeIds: ["st-or", "st-off", "st-adm"], availabilityRules: avail([1, 2, 3, 4, 5]),
    isActive: true, isAutoScheduled: true, specialQualifications: [],
  });
  const ids = ["a", "b", "c", "d"];
  const input = (o: Partial<AutoScheduleInput> = {}): AutoScheduleInput => ({
    dates: WEEK, staff: ids.map(person), shiftTypes: [OR, OFF, ADM], existingAssignments: [],
    payPeriods: [{ startDate: "2025-05-11", endDate: "2025-05-24", targetHours: 40 }],
    holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [], dayPreferences: [],
    historicalAssignments: [], schedulingPreferences: PREFS, equityFactors: [], followRules: [],
    staffingRequirements: ["1", "2", "3", "4", "5"].map((dayKey) => ({ shiftTypeId: "st-or", dayKey, minCount: 1, preferredCount: 0 })),
    ...o,
  });
  const spread = (r: AutoScheduleResult) => {
    const counts = WEEK.map((d) => ids.filter((id) => cellOf(r, id, d) === "OR").length);
    return Math.max(...counts) - Math.min(...counts);
  };

  it("the file keeps every OR day of the unbalanced plan; the move still evens the days (a request would stop it)", () => {
    const plan = autoSchedule(input({ skipDayBalancePass: true }));
    expect(spread(plan)).toBeGreaterThan(1); // precondition: the move has work to do
    const orDays = ids.flatMap((staffId) => WEEK.filter((d) => cellOf(plan, staffId, d) === "OR").map((date) => ({ staffId, date })));
    const withFile = autoSchedule(input({ fileProposals: orDays.map((x) => ({ ...x, shiftTypeId: "st-or" })) }));
    expect(spread(withFile)).toBeLessThanOrEqual(1);
    // The same days as soft requests are protected from the move: the contrast the plan names.
    const asRequests = orDays.map((x, i) => ({
      id: `q${i}`, staffId: x.staffId, startDate: x.date, endDate: x.date, kind: "REQUEST_SHIFT" as const, shiftTypeIds: ["st-or"],
      leaveShiftTypeId: null, strength: "soft" as const, status: "approved" as const,
    }));
    expect(spread(autoSchedule(input({ scheduleRequests: asRequests })))).toBeGreaterThan(1);
  });
});
