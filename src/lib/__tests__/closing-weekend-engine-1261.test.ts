import { describe, expect, it } from "vitest";
import { autoSchedule, type AutoScheduleInput, type ScheduleAssignment, type ScheduleStaff } from "../auto-scheduler";
import { applyScenario, closingReservations } from "../scenario";
import { withDayCaps, type TestShift } from "./test-day-caps";

// Card #1261 slice 4: a run whose last day is a Saturday gives the whole weekend to one person. The run is the
// pay period 2027-03-21 to 04-03; Sunday 04-04 opens the next one. Only the weekend shift is needed, on Sat/Sun.
const SAT = "2027-04-03", SUN = "2027-04-04", MON = "2027-04-05";
const DATES = Array.from({ length: 14 }, (_, i) => new Date(Date.UTC(2027, 2, 21 + i)).toISOString().slice(0, 10));
const shift = (id: string, o: Partial<TestShift> = {}): TestShift => ({
  id, code: id.toUpperCase(), name: id, defaultHours: 8, defaultHoursWeekend: 8, defaultHoursHoliday: 8,
  countsTowardFte: true, countsAsHolidayWork: true, isLeave: false, isOffShift: false, isFillShift: false,
  sortOrder: 0, schedulePriority: null, weekendPaired: false, holidayWeekendPaired: false,
  ignoresWorkingDays: false, category: "clinical", autoSchedulable: true, ...o,
});
const OFF = shift("off", { isOffShift: true, autoSchedulable: false, countsTowardFte: false });
const DAY = shift("day", { autoSchedulable: false });
const WKND = shift("wknd", { schedulePriority: 10, weekendPaired: true, maxPerDay: 1 });
const staff = (id: string, o: Partial<ScheduleStaff> = {}): ScheduleStaff => ({
  id, initials: id.toUpperCase(), ftePercentage: 1, fixedHoursPerPp: null, inFairness: true, eligibleShiftTypeIds: ["wknd", "day", "off"],
  availabilityRules: [{ type: "available", strength: "rule", whenKind: "every", whenDays: [] }],
  isActive: true, isAutoScheduled: true, specialQualifications: [], ...o,
});
const cell = (staffId: string, date: string, id: string, source = "manual"): ScheduleAssignment => ({ staffId, date, shiftTypeId: id, code: id.toUpperCase(), isLocked: false, source });
// The two weekends before the last are worked already, so only the closing one is open.
const EARLIER = [cell("z", "2027-03-21", "wknd"), cell("z", "2027-03-27", "wknd"), cell("z", "2027-03-28", "wknd")];
const Z = staff("z", { isAutoScheduled: false });
const need = ["0", "6"].map((dayKey) => ({ shiftTypeId: "wknd", shiftCode: "WKND", dayKey, minCount: 1, preferredCount: 1, maxCount: 1 }));

function input(cells: ScheduleAssignment[], o: Partial<AutoScheduleInput> = {}): AutoScheduleInput {
  return withDayCaps({
    dates: DATES, staff: [staff("a"), staff("b"), Z], shiftTypes: [OFF, DAY, WKND], existingAssignments: EARLIER,
    payPeriods: [{ startDate: DATES[0], endDate: SAT, targetHours: 80 }, { startDate: SUN, endDate: "2027-04-17", targetHours: 80 }],
    holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [], historicalAssignments: [], staffingRequirements: need,
    schedulingPreferences: { prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2, fourDayWeekendWeight: 3 },
    equityFactors: [], followRules: [], writableFrom: "2027-03-01",
    closing: { second: SUN, through: "2027-04-17", from: "2027-04-02", cells, requests: [] }, ...o,
  });
}
const weekend = (i: AutoScheduleInput) => {
  const r = autoSchedule(i);
  const on = (d: string) => r.suggestions.filter((s) => s.date === d && s.shiftTypeId === "wknd").map((s) => s.staffId);
  return { sat: on(SAT), sun: on(SUN), r };
};
const fullPeriod = (id: string) => ["06", "07", "08", "09", "12", "13", "14", "15", "16", "17"].map((d) => cell(id, `2027-04-${d}`, "day"));

describe("a run that ends on the first day of a paired weekend (card #1261)", () => {
  it("gives both days to one person, and writes nothing else past its end", () => {
    const { sat, sun, r } = weekend(input([]));
    expect(sat).toHaveLength(1);
    expect(sun).toEqual(sat);
    expect(r.suggestions.filter((s) => s.date > SAT)).toHaveLength(1);
  });

  it("picks someone else when the second day is taken, the next pay period is full, or Monday doesn't fit", () => {
    for (const cells of [[cell("a", SUN, "day")], fullPeriod("a")]) expect(weekend(input(cells))).toMatchObject({ sat: ["b"], sun: ["b"] });
    expect(weekend(input([cell("b", SUN, "off")]))).toMatchObject({ sat: ["a"], sun: ["a"] });
    const followRules = [{ sourceShiftId: "wknd", allowedShiftId: "day", allowOffShifts: false, mode: "block" }];
    expect(weekend(input([cell("a", MON, "day")], { followRules }))).toMatchObject({ sat: ["b"], sun: ["b"] });
  });

  it("passes over someone whose eligibility rule closes the day owed after the weekend", () => {
    const adm = shift("adm", { autoSchedulable: false });
    const eligibleShiftTypeIds = ["wknd", "day", "adm", "off"];
    const noAdm = { shiftTypeId: "adm", type: "ineligible" as const, strength: "rule" as const, whenKind: "every", whenDays: [] };
    for (const [barred, other] of [["a", "b"], ["b", "a"]]) {
      const people = ["a", "b"].map((id) => staff(id, { eligibleShiftTypeIds, shiftEligibilityRules: id === barred ? [noAdm] : [] }));
      const { sat, sun } = weekend(input([], {
        staff: [...people, Z], shiftTypes: [OFF, DAY, WKND, adm],
        requiredFollowers: [{ sourceShiftId: "wknd", followerShiftId: "adm", scope: "each_run", countsTowardTargets: false }],
      }));
      expect([sat, sun]).toEqual([[other], [other]]);
    }
  });

  it("gives the first day to whoever has the second already", () => {
    for (const id of ["a", "b"]) {
      const { sat, sun } = weekend(input([cell(id, SUN, "wknd")]));
      expect(sat).toEqual([id]);
      expect(sun).toEqual([]); // there already
    }
  });

  it("leaves the weekend open, and says why, when nobody can take both days", () => {
    const { sat, sun, r } = weekend(input([cell("a", SUN, "day"), ...fullPeriod("b")]));
    expect([sat, sun]).toEqual([[], []]);
    expect(r.warnings.find((w) => w.includes(`${SAT}/${SUN}`))).toMatch(/A: already has something that day; B: their next pay period is already full/);
  });

  it("judges both days against the share when a weekend counts as two", () => {
    const limited = { ...WKND, shareLimit: true, pairedWeekendCount: 2 };
    // Four units are owed in April's first days and Sunday; each of two people is owed one of the weekend's two.
    const { sat, sun, r } = weekend(input([], { shiftTypes: [OFF, DAY, limited] }));
    expect(sun).toEqual(sat);
    expect(sat).toHaveLength(1);
    expect(r.warnings.filter((w) => w.includes("over their FTE share"))).toHaveLength(1);
    const one = weekend(input([], { shiftTypes: [OFF, DAY, { ...limited, pairedWeekendCount: 1 }] }));
    expect(one.sun).toEqual(one.sat);
    expect(one.r.warnings.filter((w) => w.includes("over their FTE share"))).toEqual([]);
  });

  it("leaves the second day to a holiday rule that claims it", () => {
    const rule = { id: "r", name: "Holiday", holidayTypeId: "h", days: [{ offset: 0, shiftTypeId: "wknd" }, { offset: 1, shiftTypeId: "wknd" }] };
    const { sun } = weekend(input([], { holidays: [{ date: SUN, holidayTypeId: "h" }], holidayRules: [rule] as AutoScheduleInput["holidayRules"] }));
    expect(sun).toEqual([]);
  });

  it("changes nothing for a run without a closing weekend", () => {
    const { closing, ...without } = input([]);
    expect(closing).toBeDefined();
    const { sat, r } = weekend(without);
    expect(sat).toEqual([]);
    expect(r.suggestions.some((s) => s.date > SAT)).toBe(false);
    // A run ending on another day is the same with the field there or not.
    const friday = { ...without, dates: DATES.slice(0, 13) };
    expect(autoSchedule({ ...friday, closing })).toEqual(autoSchedule(friday));
  });
});

describe("the closing weekend in Live (card #1261)", () => {
  function enter() {
    const start = input([]);
    const first = applyScenario(start, [], []);
    const who = first.grid.find((c) => c.date === SAT)!.staffId;
    const base = { ...start, existingAssignments: first.grid.map((c) => ({ ...c, isLocked: false, source: EARLIER.some((e) => e.staffId === c.staffId && e.date === c.date) ? "manual" : undefined })) };
    const seconds = (grid: typeof first.grid) => closingReservations(grid, SAT).map((c) => `${c.staffId}:${c.shiftTypeId}`);
    return { base, first, who, other: who === "a" ? "b" : "a", seconds };
  }

  it("keeps the second day through an edit elsewhere, without counting it as a change", () => {
    const { base, first, who, seconds } = enter();
    expect(seconds(first.grid)).toEqual([`${who}:wknd`]);
    const edit = applyScenario(base, [{ staffId: "a", date: "2027-03-23", shiftTypeId: "day" }], []);
    expect(seconds(edit.grid)).toEqual([`${who}:wknd`]);
    expect(edit.changes.some((c) => c.date === SUN)).toBe(false);
  });

  it("moves the second day with the first when the first is given to someone else", () => {
    const { base, who, other, seconds } = enter();
    const moved = applyScenario(base, [{ staffId: other, date: SAT, shiftTypeId: "wknd" }], [{ staffId: who, date: SAT }]);
    expect(moved.applied).toBe(true);
    expect(seconds(moved.grid)).toEqual([`${other}:wknd`]);
  });

  it("drops the second day, with a warning, when the new person can't take it", () => {
    const { base, who, other, seconds } = enter();
    const blocked = { ...base, closing: { ...base.closing!, cells: [cell(other, SUN, "day")] } };
    const moved = applyScenario(blocked, [{ staffId: other, date: SAT, shiftTypeId: "wknd" }], [{ staffId: who, date: SAT }]);
    expect(seconds(moved.grid)).toEqual([]);
    expect(moved.softWarnings.some((w) => w.includes(`without ${SUN}`))).toBe(true);
  });
});
