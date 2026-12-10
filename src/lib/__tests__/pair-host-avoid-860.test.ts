import { describe, it, expect } from "vitest";
import { autoSchedule, type AutoScheduleInput, type ScheduleStaff, type ScheduleAssignment } from "../auto-scheduler";
import { whenToColumns, legacyPatternToWhen } from "../recurrence";
import { withDayCaps, type TestShift } from "./test-day-caps";

// Card #860 (Feb 2027 review): a paired shift (ORL, 12 h with an 8 h fill: two per pay period)
// is handed out a pair at a time. Choosing WHO gets the pair ranked people by the avoided pairs
// the shift would make on the pay period's first open day, not on the two days each person
// would actually get, so someone whose pair had to sit right before their ORC (ORL→ORC
// avoided) looked as clean as everyone else. The count is now taken on each person's own days.

const wEvery = (d: number) => whenToColumns(legacyPatternToWhen({ dayOfWeek: d, pattern: "every" }));
const avail = (days: number[]) => days.map((d) => ({ type: "available" as const, strength: "rule" as const, ...wEvery(d) }));
const staff = (id: string, o: Partial<ScheduleStaff> = {}): ScheduleStaff => ({
  id, initials: id.toUpperCase(), ftePercentage: 1, fixedHoursPerPp: null, inFairness: true,
  eligibleShiftTypeIds: ["st-or", "st-off", "st-orc", "st-orl"], availabilityRules: avail([1, 2, 3, 4, 5]),
  isActive: true, isAutoScheduled: true, specialQualifications: [], ...o,
});
const shift = (id: string, code: string, o: Partial<TestShift> = {}): TestShift => ({
  id, code, name: code, defaultHours: 8, defaultHoursWeekend: 0, defaultHoursHoliday: 0,
  countsTowardFte: true, countsAsHolidayWork: true, isLeave: false, isOffShift: false, isFillShift: false,
  sortOrder: 0, schedulePriority: null, weekendPaired: false, holidayWeekendPaired: false,
  ignoresWorkingDays: false, category: "clinical", autoSchedulable: true, ...o,
});
const OFF = shift("st-off", "X", { isOffShift: true, countsTowardFte: false, autoSchedulable: false });
const OR = shift("st-or", "OR", { schedulePriority: 30, isFillShift: true });
const ORC = shift("st-orc", "ORC", { defaultHours: 16, schedulePriority: 20 });
const ORL = shift("st-orl", "ORL", { defaultHours: 12, schedulePriority: 25 });
const ORL_SPREAD = shift("st-orl", "ORL", { defaultHours: 12, schedulePriority: 25, spreadOverMonth: true });

// PP Sun 2025-05-11 .. Sat 2025-05-24. ORL is needed on both Wednesdays (May 14 and 21): one pair.
const W1 = ["2025-05-12", "2025-05-13", "2025-05-14", "2025-05-15", "2025-05-16"];
const W2 = ["2025-05-19", "2025-05-20", "2025-05-21", "2025-05-22", "2025-05-23"];
const PP = { startDate: "2025-05-11", endDate: "2025-05-24", targetHours: 80 };
const manual = (staffId: string, date: string, shiftTypeId: string, code: string): ScheduleAssignment =>
  ({ staffId, date, shiftTypeId, code, isLocked: false, source: "manual" });
const reqOn = (shiftTypeId: string, code: string, dayKeys: string[]) =>
  dayKeys.map((dayKey) => ({ shiftTypeId, shiftCode: code, dayKey, minCount: 1, preferredCount: 1, maxCount: 1 }));
const AVOID_ORL_ORC = [{ sourceShiftId: "st-orl", avoidShiftId: "st-orc" }];

// AB's ORC on Thu May 22 sits right after the second Wednesday; CD's ORC on Fri May 16 sits
// next to neither. Same hours, same everything else: only the avoided pair tells them apart.
const ORCS = [manual("ab", "2025-05-22", "st-orc", "ORC"), manual("cd", "2025-05-16", "st-orc", "ORC")];

function input(orl: TestShift, o: Partial<AutoScheduleInput> = {}): AutoScheduleInput {
  return withDayCaps({
    dates: [...W1, ...W2], staff: [staff("ab"), staff("cd")], shiftTypes: [OR, OFF, ORC, orl],
    existingAssignments: ORCS, payPeriods: [PP],
    holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [], dayPreferences: [],
    historicalAssignments: [], staffingRequirements: reqOn("st-orl", "ORL", ["3"]),
    schedulingPreferences: { prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2, fourDayWeekendWeight: 3 },
    equityFactors: [], followRules: [],
    ...o,
  });
}
const orlDays = (r: ReturnType<typeof autoSchedule>, who: string) =>
  r.suggestions.filter((s) => s.staffId === who && s.shiftTypeId === "st-orl").map((s) => s.date).sort();
const avoidedWarnings = (r: ReturnType<typeof autoSchedule>) => r.warnings.filter((w) => w.includes("avoided pair"));

describe("the pair goes to the person whose own days make no avoided pair (card #860)", () => {
  for (const [name, orl] of [["plain", ORL], ["spread out", ORL_SPREAD]] as const) {
    it(`${name} ORL: without the avoid AB gets the pair; with it, CD does and no pair is made`, () => {
      // The setup's tie-break: with no avoid rule the pair goes to AB (the Wednesdays, May 14 and 21).
      const r0 = autoSchedule(input(orl));
      expect(orlDays(r0, "ab")).toEqual(["2025-05-14", "2025-05-21"]);
      expect(orlDays(r0, "cd")).toEqual([]);
      // With ORL→ORC avoided, AB's pair would put an ORL right before AB's ORC on the 22nd.
      const r = autoSchedule(input(orl, { followAvoids: AVOID_ORL_ORC }));
      expect(orlDays(r, "cd")).toEqual(["2025-05-14", "2025-05-21"]);
      expect(orlDays(r, "ab")).toEqual([]);
      expect(avoidedWarnings(r)).toEqual([]);
    });
  }

  it("the mirror case: CD's ORC is the one next to a Wednesday, so AB keeps the pair", () => {
    const orcs = [manual("ab", "2025-05-16", "st-orc", "ORC"), manual("cd", "2025-05-15", "st-orc", "ORC")];
    const r = autoSchedule(input(ORL_SPREAD, { existingAssignments: orcs, followAvoids: AVOID_ORL_ORC }));
    expect(orlDays(r, "ab")).toEqual(["2025-05-14", "2025-05-21"]);
    expect(avoidedWarnings(r)).toEqual([]);
  });

  it("a hard ORL minimum still outranks the avoid: AB owes the pair and gets it, and the pair is named", () => {
    const minOrl = { shiftMinimumTargets: [{ shiftTypeId: "st-orl", minCount: 2, maxCount: null, window: "pay_period", windowDays: null }] } as Partial<ScheduleStaff>;
    const r = autoSchedule(input(ORL_SPREAD, { staff: [staff("ab", minOrl), staff("cd")], followAvoids: AVOID_ORL_ORC }));
    expect(orlDays(r, "ab")).toEqual(["2025-05-14", "2025-05-21"]);
    expect(r.warnings).toContain("AB 2025-05-22: ORC after ORL (an avoided pair)");
  });

  it("when everyone's pair makes one, the order is the same as without the avoid", () => {
    const orcs = [manual("ab", "2025-05-22", "st-orc", "ORC"), manual("cd", "2025-05-15", "st-orc", "ORC")];
    const r0 = autoSchedule(input(ORL_SPREAD, { existingAssignments: orcs }));
    const r = autoSchedule(input(ORL_SPREAD, { existingAssignments: orcs, followAvoids: AVOID_ORL_ORC }));
    expect(orlDays(r, "ab")).toEqual(orlDays(r0, "ab"));
    expect(orlDays(r, "cd")).toEqual(orlDays(r0, "cd"));
  });
});
