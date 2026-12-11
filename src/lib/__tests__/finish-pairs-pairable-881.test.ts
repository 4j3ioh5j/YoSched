import { describe, it, expect } from "vitest";
import { autoSchedule, type AutoScheduleInput, type ScheduleStaff, type ScheduleAssignment } from "../auto-scheduler";
import { whenToColumns, legacyPatternToWhen } from "../recurrence";
import { withDayCaps, type TestShift } from "./test-day-caps";

// Card #881 (Feb 2027 review): a paired shift (ORL, 12 h with an 8 h fill: two per pay period)
// first lets each person who holds half a pair (one ORL from earlier in the pay period) finish it.
// Each finisher took their own best day without asking whether the days left could still be
// paired. In February the three finishers took Feb 3, 4 and 5, leaving Feb 1 and 2 back to back;
// ORL after ORL is blocked, so no one could take both, and two people each got one lone ORL (+4 h).
// A finisher now prefers a day that leaves the rest pairable, when one exists that is no worse on
// the gap, the avoided pairs, the Prefer rules and the soft maximums.

const wEvery = (d: number) => whenToColumns(legacyPatternToWhen({ dayOfWeek: d, pattern: "every" }));
const avail = (days: number[]) => days.map((d) => ({ type: "available" as const, strength: "rule" as const, ...wEvery(d) }));
const staff = (id: string, o: Partial<ScheduleStaff> = {}): ScheduleStaff => ({
  id, initials: id.toUpperCase(), ftePercentage: 1, fixedHoursPerPp: null, inFairness: true,
  eligibleShiftTypeIds: ["st-or", "st-off", "st-orl"], availabilityRules: avail([1, 2, 3, 4, 5]),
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
const ORL = shift("st-orl", "ORL", { defaultHours: 12, schedulePriority: 25 });
const ORL_SPREAD = shift("st-orl", "ORL", { defaultHours: 12, schedulePriority: 25, spreadOverMonth: true });

// PP Sun 2025-05-11 .. Sat 2025-05-24. Week 1 is already filled in (as January was in February's
// first pay period): AB, CD and EF each hold one ORL, everyone else works OR. Week 2 is scheduled:
// one ORL every weekday, five days, so three finishers and one pair.
const W1 = ["2025-05-12", "2025-05-13", "2025-05-14", "2025-05-15", "2025-05-16"];
const W2 = ["2025-05-19", "2025-05-20", "2025-05-21", "2025-05-22", "2025-05-23"];
const PP = { startDate: "2025-05-11", endDate: "2025-05-24", targetHours: 80 };
const IDS = ["ab", "cd", "ef", "gh", "ij", "kl"];
const HALF = new Map([["ab", "2025-05-12"], ["cd", "2025-05-13"], ["ef", "2025-05-14"]]);
const week1 = (): ScheduleAssignment[] => IDS.flatMap((id) => W1.map((date) => {
  const orl = HALF.get(id) === date;
  return { staffId: id, date, shiftTypeId: orl ? "st-orl" : "st-or", code: orl ? "ORL" : "OR", isLocked: true, source: "manual" };
}));
const reqOn = (dayKeys: string[]) =>
  dayKeys.map((dayKey) => ({ shiftTypeId: "st-orl", shiftCode: "ORL", dayKey, minCount: 1, preferredCount: 1, maxCount: 1 }));
const BLOCK_ORL_ORL = [{ sourceShiftId: "st-orl", allowedShiftId: "st-orl", allowOffShifts: false, mode: "block" as const }];

function input(orl: TestShift, o: Partial<AutoScheduleInput> = {}): AutoScheduleInput {
  return withDayCaps({
    dates: W2, staff: IDS.map((id) => staff(id)), shiftTypes: [OR, OFF, orl],
    existingAssignments: week1(), payPeriods: [PP],
    holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [], dayPreferences: [],
    historicalAssignments: [], staffingRequirements: reqOn(["1", "2", "3", "4", "5"]),
    schedulingPreferences: { prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2, fourDayWeekendWeight: 3 },
    equityFactors: [], followRules: BLOCK_ORL_ORL,
    ...o,
  });
}
type Result = ReturnType<typeof autoSchedule>;
const orlDays = (r: Result, who: string) =>
  r.suggestions.filter((s) => s.staffId === who && s.shiftTypeId === "st-orl").map((s) => s.date).sort();
const weekTwoOrls = (r: Result) => IDS.flatMap((id) => orlDays(r, id).map((d) => `${d} ${id}`)).sort();

function expectAllPaired(r: Result): void {
  // Every weekday of week 2 has its one ORL.
  for (const d of W2) expect(r.suggestions.filter((s) => s.shiftTypeId === "st-orl" && s.date === d), d).toHaveLength(1);
  // Nobody ends the pay period with an odd number of ORL (week 1's half pairs included).
  for (const id of IDS) expect((orlDays(r, id).length + (HALF.has(id) ? 1 : 0)) % 2, id).toBe(0);
  // Each half-pair holder finished with exactly one more.
  for (const id of HALF.keys()) expect(orlDays(r, id), id).toHaveLength(1);
  // No lone ORL left over, and no one over target. Done by the ORL step itself, not patched
  // up by the hour-balance repair (it swaps between two people only, and in February it could not).
  expect(r.suggestions.filter((s) => /unpaired remainder/.test(s.reason))).toEqual([]);
  expect(r.suggestions.filter((s) => s.shiftTypeId === "st-orl" && s.step !== "orl")).toEqual([]);
  expect(r.warnings.filter((w) => /over target/.test(w))).toEqual([]);
  // The block holds: no one has ORL two days running.
  for (const id of IDS) {
    const ds = orlDays(r, id);
    for (let i = 1; i < ds.length; i++) expect(W2.indexOf(ds[i]) - W2.indexOf(ds[i - 1]), id).toBeGreaterThan(1);
  }
}

describe("finishing half pairs leaves the other days pairable (card #881)", () => {
  for (const [name, orl] of [["plain", ORL], ["spread out", ORL_SPREAD]] as const) {
    it(`${name} ORL: the three finishers leave two days one person can pair`, () => {
      const r = autoSchedule(input(orl));
      expectAllPaired(r);
    });

    it(`${name} ORL: is the same on every run`, () => {
      expect(weekTwoOrls(autoSchedule(input(orl)))).toEqual(weekTwoOrls(autoSchedule(input(orl))));
    });
  }

  it("without the ORL→ORL block the finishers keep their own best days (nothing to fix)", () => {
    // Back-to-back days can be paired when the block is off, so the finish step has no reason
    // to move anyone; the result is all paired either way.
    const r = autoSchedule(input(ORL, { followRules: [] }));
    for (const d of W2) expect(r.suggestions.filter((s) => s.shiftTypeId === "st-orl" && s.date === d), d).toHaveLength(1);
    expect(r.suggestions.filter((s) => /unpaired remainder/.test(s.reason))).toEqual([]);
  });
  it("the old behavior (the check off) strands the last two days: the test's shape is the bug", () => {
    const r = autoSchedule(input(ORL, { skipPairableFinishForTest: true }));
    expect(r.suggestions.filter((s) => /unpaired remainder/.test(s.reason)).length).toBeGreaterThan(0);
  });

  it("a day that would add an avoided pair is not used to fix the rest", () => {
    // Each finisher works ORC on Fri May 23, so none can take ORL that day, and ORL on Thu 22
    // would sit right before their ORC. Without an avoid rule a finisher takes the 22nd so that
    // the rest pairs; with ORL→ORC avoided the check must not buy pairing with an avoided pair.
    const ORC = shift("st-orc", "ORC", { defaultHours: 16, schedulePriority: 20 });
    const orcs: ScheduleAssignment[] = [...HALF.keys()].map((id) =>
      ({ staffId: id, date: "2025-05-23", shiftTypeId: "st-orc", code: "ORC", isLocked: true, source: "manual" }));
    const withOrc = (o: Partial<AutoScheduleInput> = {}) => input(ORL, {
      shiftTypes: [OR, OFF, ORL, ORC], existingAssignments: [...week1(), ...orcs],
      staff: IDS.map((id) => staff(id, { eligibleShiftTypeIds: ["st-or", "st-off", "st-orl", "st-orc"] })), ...o,
    });
    // Who finishes on the 22nd in the finish step itself (a later repair may still move people).
    const finishers22 = (r: Result) => r.suggestions
      .filter((s) => s.date === "2025-05-22" && /finishes pair/.test(s.reason)).map((s) => s.staffId);
    const free = autoSchedule(withOrc());
    expect(finishers22(free)).toHaveLength(1);
    expect(free.suggestions.filter((s) => /unpaired remainder/.test(s.reason))).toEqual([]);
    const avoided = autoSchedule(withOrc({ followAvoids: [{ sourceShiftId: "st-orl", avoidShiftId: "st-orc" }] }));
    const old = autoSchedule(withOrc({ skipPairableFinishForTest: true, followAvoids: [{ sourceShiftId: "st-orl", avoidShiftId: "st-orc" }] }));
    expect(finishers22(avoided)).toEqual([]);
    // With the avoid, the result is exactly the old behavior's.
    expect(weekTwoOrls(avoided)).toEqual(weekTwoOrls(old));
  });

  // Who finished in the finish step itself.
  const finishers = (r: Result) => r.suggestions.filter((s) => /finishes pair/.test(s.reason)).map((s) => `${s.date} ${s.staffId}`).sort();

  it("a day whose hours would leave the finisher unable to land on target is not used (review: hours stay fillable)", () => {
    // The weekend starts on Thursday here, and ORL counts 10 h on a weekend day (OR still 8 h).
    // A finisher holds 36 h to go: ORL on a weekday leaves 24 (three OR days), on Thu 22 or
    // Fri 23 it leaves 26, which no OR days can fill. So the only fix for the stranded Thu-Fri
    // (a finisher on one of them) must be refused: every finisher still finishes, as before.
    const OR_WE = shift("st-or", "OR", { schedulePriority: 30, isFillShift: true, defaultHoursWeekend: 8 });
    const ORL_WE = shift("st-orl", "ORL", { defaultHours: 12, defaultHoursWeekend: 10, schedulePriority: 25 });
    const thuFri = (o: Partial<AutoScheduleInput> = {}) => input(ORL_WE, {
      shiftTypes: [OR_WE, OFF, ORL_WE],
      schedulingPreferences: { ...input(ORL_WE).schedulingPreferences, weekendStartDow: 4 }, ...o,
    });
    const r = autoSchedule(thuFri());
    const old = autoSchedule(thuFri({ skipPairableFinishForTest: true }));
    expect(finishers(r).map((x) => x.split(" ")[1]).sort()).toEqual(["ab", "cd", "ef"]);
    expect(finishers(r).every((x) => x < "2025-05-22")).toBe(true);
    expect(weekTwoOrls(r)).toEqual(weekTwoOrls(old));
  });

  it("a finisher is not counted as a host for the days left (review: project the finish)", () => {
    // Only the three finishers can work ORL, at 90% (72 h), and going over hours is prohibited.
    // With 44 h done, a pair (24 h) would fit before they finish (68 h) but not after
    // (56 + 24 = 80 > 72). So nobody can pair the two days left, wherever the finishers go, and
    // nothing is gained by moving them: they keep their own best days. (Counted as a host on
    // their hours before finishing, a finisher would look able to pair them, and the check
    // would move someone for nothing.)
    const onlyHolders = () => IDS.map((id) => staff(id, HALF.has(id)
      ? { ftePercentage: 0.9 } : { eligibleShiftTypeIds: ["st-or", "st-off"] }));
    const noOver = { staff: onlyHolders(), factorOrder: [{ key: "overHours", sortOrder: 0, enabled: true, hoursPolicy: "prohibited" as const }] };
    const r = autoSchedule(input(ORL, noOver));
    const old = autoSchedule(input(ORL, { ...noOver, skipPairableFinishForTest: true }));
    expect(finishers(r).map((x) => x.split(" ")[1]).sort()).toEqual(["ab", "cd", "ef"]);
    expect(finishers(r)).toEqual(finishers(old));
    expect(weekTwoOrls(r)).toEqual(weekTwoOrls(old));
  });

  it("a finisher whose options are only partly scored when the search runs out keeps their own best day (card #883)", () => {
    // Seven people with their own weekdays, three finishers, spread-out ORL. The look-ahead has a
    // work budget; when it runs out part way through a finisher's options, the options scored so
    // far must not decide. They did: at a budget of 13, S2 took Tue 20 and S1 Thu 22, days neither
    // the full search (S1 Mon 19, S2 Wed 21) nor the old behavior (S1 Wed 21, S2 Thu 22) gives.
    const days: Record<string, number[]> = {
      s0: [1, 3, 4, 5], s1: [1, 2, 3, 4, 5], s2: [1, 2, 3, 4, 5], s3: [2, 3, 4, 5], s4: [1, 2, 4, 5], s5: [1, 2, 3], s6: [1, 2, 3, 5],
    };
    const half = new Map([["s0", "2025-05-14"], ["s1", "2025-05-12"], ["s2", "2025-05-12"]]);
    const ids = Object.keys(days);
    const base: Partial<AutoScheduleInput> = {
      staff: ids.map((id) => staff(id, { availabilityRules: avail(days[id]) })),
      existingAssignments: ids.flatMap((id) => W1.map((date) => {
        const orl = half.get(id) === date;
        return { staffId: id, date, shiftTypeId: orl ? "st-orl" : "st-or", code: orl ? "ORL" : "OR", isLocked: true, source: "manual" };
      })),
    };
    const run = (o: Partial<AutoScheduleInput>) => autoSchedule(input(ORL_SPREAD, { ...base, ...o }));
    const dayOf = (r: Result, id: string) => finishers(r).find((x) => x.endsWith(` ${id}`))?.split(" ")[0];
    const full = run({});
    const old = run({ skipPairableFinishForTest: true });
    expect(finishers(full)).not.toEqual(finishers(old)); // the look-ahead matters here
    for (let budget = 0; budget <= 200; budget++) {
      const r = run({ lookAheadBudgetForTest: budget });
      for (const id of half.keys()) expect([dayOf(full, id), dayOf(old, id)], `budget ${budget}, ${id}`).toContain(dayOf(r, id));
    }
    expect(finishers(run({ lookAheadBudgetForTest: 200 }))).toEqual(finishers(full));
  });

  describe("a finish of more than one day (a 10 h shift against the 8 h fill: groups of four)", () => {
    // ICU is 10 h, so it goes in fours per pay period. HH holds two from week 1 (Mon 12, Tue 13),
    // so it finishes with two more; GH is the only other ICU person and works Mon-Thu only, so GH
    // can take the other four only if HH leaves Mon 19 - Thu 22 free. HH's own best-spread days
    // are Mon 19 and Sat 24; Fri 23 + Sat 24 leaves GH's four.
    const ICU = shift("st-icu", "ICU", { defaultHours: 10, defaultHoursWeekend: 10, schedulePriority: 25 });
    const OR6 = shift("st-or", "OR", { schedulePriority: 30, isFillShift: true, defaultHoursWeekend: 8 });
    const SIX = [...W2, "2025-05-24"];
    const W1HH = new Set(["2025-05-12", "2025-05-13"]);
    const ids = ["gh", "hh", "ij", "kl"];
    const icuStaff = (id: string): ScheduleStaff => staff(id, {
      eligibleShiftTypeIds: id === "ij" || id === "kl" ? ["st-or", "st-off"] : ["st-or", "st-off", "st-icu"],
      availabilityRules: avail(id === "gh" ? [1, 2, 3, 4] : [1, 2, 3, 4, 5, 6]),
    });
    const week1Icu = (): ScheduleAssignment[] => ids.flatMap((id) => W1.map((date) => {
      const icu = id === "hh" && W1HH.has(date);
      return { staffId: id, date, shiftTypeId: icu ? "st-icu" : "st-or", code: icu ? "ICU" : "OR", isLocked: true, source: "manual" };
    }));
    const icuInput = (o: Partial<AutoScheduleInput> = {}): AutoScheduleInput => withDayCaps({
      dates: SIX, staff: ids.map(icuStaff), shiftTypes: [OR6, OFF, ICU],
      existingAssignments: week1Icu(), payPeriods: [PP],
      holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [], dayPreferences: [],
      historicalAssignments: [],
      staffingRequirements: ["1", "2", "3", "4", "5", "6"].map((dayKey) => ({ shiftTypeId: "st-icu", shiftCode: "ICU", dayKey, minCount: 1, preferredCount: 1, maxCount: 1 })),
      schedulingPreferences: { prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2, fourDayWeekendWeight: 3 },
      equityFactors: [], followRules: [],
      ...o,
    });
    const icuDays = (r: Result, who: string) =>
      r.suggestions.filter((s) => s.staffId === who && s.shiftTypeId === "st-icu").map((s) => s.date).sort();

    // The ICU cells the ICU step placed itself (a later hours repair may still move cells).
    const stepIcu = (r: Result) => r.suggestions.filter((s) => s.shiftTypeId === "st-icu" && s.step === "icu")
      .map((s) => `${s.date} ${s.staffId} ${/finishes pair/.test(s.reason) ? "finish" : "group"}`).sort();

    it("the finisher takes the two days that leave the other four to the one person who can take them", () => {
      const r = autoSchedule(icuInput());
      expect(stepIcu(r)).toEqual([
        "2025-05-19 gh group", "2025-05-20 gh group", "2025-05-21 gh group", "2025-05-22 gh group",
        "2025-05-23 hh finish", "2025-05-24 hh finish",
      ]);
      expect(r.suggestions.filter((s) => s.shiftTypeId === "st-icu" && s.step !== "icu")).toEqual([]);
      expect(r.suggestions.filter((s) => /unpaired remainder/.test(s.reason))).toEqual([]);
      expect(r.warnings.filter((w) => /over target/.test(w))).toEqual([]);
      // The shape: on its own the finisher strands GH, and the hours repair has to step in.
      const old = autoSchedule(icuInput({ skipPairableFinishForTest: true }));
      expect(old.suggestions.filter((s) => s.shiftTypeId === "st-icu" && s.step !== "icu").length).toBeGreaterThan(0);
    });

    it("an avoided pair inside the finisher's own two days counts (Fri then Sat), so it is not used", () => {
      // ICU→ICU avoided: Fri 23 + Sat 24 hold an avoided pair between the two finishing days,
      // which HH's own best days (Mon 19, Sat 24) don't. The group is judged whole.
      const avoid = [{ sourceShiftId: "st-icu", avoidShiftId: "st-icu" }];
      const r = autoSchedule(icuInput({ followAvoids: avoid }));
      const old = autoSchedule(icuInput({ followAvoids: avoid, skipPairableFinishForTest: true }));
      expect(r.suggestions.filter((s) => s.date === "2025-05-23" && /finishes pair/.test(s.reason))).toEqual([]);
      expect(stepIcu(r)).toEqual(stepIcu(old));
      expect(r.suggestions.map((s) => `${s.date} ${s.staffId} ${s.shiftTypeId}`).sort())
        .toEqual(old.suggestions.map((s) => `${s.date} ${s.staffId} ${s.shiftTypeId}`).sort());
    });
  });
});
