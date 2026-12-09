import { describe, it, expect } from "vitest";
import { autoSchedule, type AutoScheduleInput, type ScheduleStaff, type ScheduleAssignment } from "../auto-scheduler";
import { whenToColumns, legacyPatternToWhen } from "../recurrence";
import { withDayCaps, type TestShift } from "./test-day-caps";

// Card #854 (the owner): spacing GROUPS. Marked shifts are spaced within their group; groups only keep
// a short preferred gap between them (spreadMixGapDays). Everything in Main = the old one pot.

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

// PP Sun 2025-05-11 .. Sat 2025-05-24.
const W1 = ["2025-05-12", "2025-05-13", "2025-05-14", "2025-05-15", "2025-05-16"];
const W2 = ["2025-05-19", "2025-05-20", "2025-05-21", "2025-05-22", "2025-05-23"];
const PP = { startDate: "2025-05-11", endDate: "2025-05-24", targetHours: 80 };
const manual = (staffId: string, date: string, shiftTypeId: string, code: string): ScheduleAssignment =>
  ({ staffId, date, shiftTypeId, code, isLocked: false, source: "manual" });
const reqOn = (shiftTypeId: string, code: string, dayKeys: string[]) =>
  dayKeys.map((dayKey) => ({ shiftTypeId, shiftCode: code, dayKey, minCount: 1, preferredCount: 1, maxCount: 1 }));

function input(o: Partial<AutoScheduleInput> = {}): AutoScheduleInput {
  return withDayCaps({
    dates: [...W1, ...W2], staff: [], shiftTypes: [OR, OFF, ORC, ORL], existingAssignments: [], payPeriods: [PP],
    holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [], dayPreferences: [],
    historicalAssignments: [], staffingRequirements: [],
    schedulingPreferences: { prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2, fourDayWeekendWeight: 3 },
    equityFactors: [], followRules: [],
    ...o,
  });
}
const at = (r: ReturnType<typeof autoSchedule>, inp: AutoScheduleInput, who: string, d: string) =>
  r.suggestions.find((s) => s.staffId === who && s.date === d)?.code ?? inp.existingAssignments.find((a) => a.staffId === who && a.date === d)?.code;
const orcOn = (r: ReturnType<typeof autoSchedule>, d: string) => r.suggestions.find((s) => s.date === d && s.shiftTypeId === "st-orc")?.staffId;

const CALL = shift("st-call", "CALL", { defaultHours: 8 });
const ALL = [OR, OFF, ORC, ORL, CALL];
const mark = (ids: string[]) => ALL.map((s) => (ids.includes(s.id) ? { ...s, spreadOverMonth: true } : s));
const elig = { eligibleShiftTypeIds: ["st-or", "st-off", "st-orc", "st-orl", "st-call"] };
const both = (o: Partial<AutoScheduleInput>, ids: string[]) =>
  [autoSchedule(input({ ...o, shiftTypes: ALL })), autoSchedule(input({ ...o, shiftTypes: mark(ids) }))] as const;
const ofShift = (r: ReturnType<typeof autoSchedule>, st: string) =>
  r.suggestions.filter((s) => s.shiftTypeId === st).map((s) => `${s.staffId}${s.date.slice(8)}`).sort();
const spreadWarnings = (r: ReturnType<typeof autoSchedule>) => r.warnings.filter((w) => w.includes("spread shifts"));
const MIN = (n: number) => ({ shiftMinimumTargets: [{ shiftTypeId: "st-orc", minCount: n, maxCount: null, window: "pay_period", windowDays: null }] }) as Partial<ScheduleStaff>;
const groups = (m: Record<string, string | undefined>) => ALL.map((s) => (s.id in m ? { ...s, spreadOverMonth: true, spreadGroup: m[s.id] } : s));
const withGap = (o: Partial<AutoScheduleInput>, gap: number): Partial<AutoScheduleInput> =>
  ({ ...o, schedulingPreferences: { ...input().schedulingPreferences, spreadMixGapDays: gap } });
const run = (o: Partial<AutoScheduleInput>, m: Record<string, string | undefined>, gap: number) =>
  autoSchedule(input({ ...withGap(o, gap), shiftTypes: groups(m) }));

// AB worked a CALL Tuesday, CD an OR (same hours); Thursday's ORC is otherwise a tie.
const tie = { staff: [staff("ab", elig), staff("cd", elig)], existingAssignments: [manual("ab", W1[1], "st-call", "CALL"), manual("cd", W1[1], "st-or", "OR")], staffingRequirements: reqOn("st-orc", "ORC", ["4"]) };

describe("spacing groups decide who gets a marked shift (card #854)", () => {
  it("ORC in its own group: AB's CALL no longer counts against them, outside the gap", () => {
    expect(orcOn(run(tie, { "st-orc": "", "st-call": "" }, 2), W1[3])).toBe("cd"); // one pot (today)
    expect(orcOn(run(tie, { "st-orc": "ORC only", "st-call": "" }, 2), W1[3])).toBe("ab"); // CALL is 2 days away: gap 2 is kept
  });

  it("the gap between groups still steers it: two days apart is too close for a gap of 3", () => {
    expect(orcOn(run(tie, { "st-orc": "ORC only", "st-call": "" }, 3), W1[3])).toBe("cd");
  });

  it("two different shifts can share a custom group; the name is case- and space-blind", () => {
    expect(orcOn(run(tie, { "st-orc": "Calls", "st-call": "calls " }, 0), W1[3])).toBe("cd");
  });

  it("a typed Main is the default group (review #5786)", () => {
    expect(orcOn(run(tie, { "st-orc": "MAIN", "st-call": undefined }, 0), W1[3])).toBe("cd");
    expect(orcOn(run(tie, { "st-orc": " main", "st-call": "" }, 0), W1[3])).toBe("cd");
  });

  it("separate groups with the gap off = the other shift not marked at all", () => {
    expect(run(tie, { "st-orc": "a", "st-call": "b" }, 0)).toEqual(run(tie, { "st-orc": "a" }, 0));
  });
});

describe("everything in Main is exactly the old behavior (card #854)", () => {
  it("the card #266 month: '', 'Main', a missing group and any gap give the same run", async () => {
    const { fixture } = await import("./engine-266-fixture");
    const base = autoSchedule(fixture());
    for (const g of ["", "Main", undefined]) for (const gap of [0, 3, 14]) {
      const f = fixture();
      const inp = { ...f, shiftTypes: f.shiftTypes.map((s) => (s.spreadOverMonth ? { ...s, spreadGroup: g } : s)), schedulingPreferences: { ...f.schedulingPreferences, spreadMixGapDays: gap } };
      expect(autoSchedule(inp)).toEqual(base);
    }
  });

  it("the tie and the paired groups: one named group for all = no group", () => {
    expect(run(tie, { "st-orc": "x", "st-call": "X" }, 3)).toEqual(autoSchedule(input({ ...tie, shiftTypes: mark(["st-orc", "st-call"]) })));
  });
});

describe("paired groups and the report (card #854)", () => {
  const o = {
    staff: [staff("ab", elig), staff("cd", elig)],
    existingAssignments: [manual("ab", W1[0], "st-call", "CALL"), manual("ab", W1[3], "st-call", "CALL"), manual("cd", W2[3], "st-call", "CALL")],
    staffingRequirements: reqOn("st-orl", "ORL", ["1", "5"]),
  };
  it("ORL pairs ignore CALLs of another group when the gap is off", () => {
    expect(run(o, { "st-orl": "orl", "st-call": "call" }, 0)).toEqual(run(o, { "st-orl": "orl" }, 0));
  });

  // AB: CALL Mon+Tue, the engine adds Wednesday's ORC (CD is busy then).
  const bunched = {
    staff: [staff("ab", elig), staff("cd", elig)],
    existingAssignments: [manual("ab", W1[0], "st-call", "CALL"), manual("ab", W1[1], "st-call", "CALL"), manual("cd", W1[2], "st-or", "OR")],
    staffingRequirements: reqOn("st-orc", "ORC", ["3"]),
  };
  it("bunching is reported per group", () => {
    expect(spreadWarnings(run(bunched, { "st-orc": "", "st-call": "" }, 0))).toHaveLength(1);
    const split = run(bunched, { "st-orc": "orc", "st-call": "" }, 0);
    expect(at(split, input(bunched), "ab", W1[2])).toBe("ORC");
    expect(spreadWarnings(split)).toEqual([]);
  });
});
