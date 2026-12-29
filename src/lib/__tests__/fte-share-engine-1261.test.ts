import { describe, expect, it } from "vitest";
import { autoSchedule, type AutoScheduleInput, type ScheduleAssignment, type ScheduleStaff } from "../auto-scheduler";
import { legacyPatternToWhen, whenToColumns } from "../recurrence";
import type { ScheduleRequestData } from "../schedule-requests";
import type { ShiftEligibilityRule } from "../shift-eligibility";
import { withDayCaps, type TestShift } from "./test-day-caps";

// Cards #1261 and #1264: "Share by FTE" in the engine. June 2, 2025 is a Monday; no hours targets unless a test sets them.
const every = (d: number) => whenToColumns(legacyPatternToWhen({ dayOfWeek: d, pattern: "every" }));
const staff = (id: string, o: Partial<ScheduleStaff> = {}): ScheduleStaff => ({
  id, initials: id.toUpperCase(), ftePercentage: 1, fixedHoursPerPp: null, inFairness: true,
  eligibleShiftTypeIds: ["one", "two", "off"],
  availabilityRules: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ type: "available" as const, strength: "rule" as const, ...every(d) })),
  isActive: true, isAutoScheduled: true, specialQualifications: [], ...o,
});
const shift = (id: string, o: Partial<TestShift> = {}): TestShift => ({
  id, code: id.toUpperCase(), name: id, defaultHours: 8, defaultHoursWeekend: 0, defaultHoursHoliday: 0,
  countsTowardFte: false, countsAsHolidayWork: true, isLeave: false, isOffShift: false, isFillShift: false,
  sortOrder: 0, schedulePriority: null, weekendPaired: false, holidayWeekendPaired: false,
  ignoresWorkingDays: false, category: "clinical", autoSchedulable: true, ...o,
});
const OFF = shift("off", { isOffShift: true, autoSchedulable: false });
const ONE = shift("one", { schedulePriority: 10, shareLimit: true });
const TWO = shift("two", { schedulePriority: 20, shareLimit: true, shareWithShiftId: "one" });
const WEEK = ["2025-06-02", "2025-06-03", "2025-06-04", "2025-06-05", "2025-06-06"];
const PPS = [
  { startDate: "2025-05-18", endDate: "2025-05-31", targetHours: 0 },
  { startDate: "2025-06-01", endDate: "2025-06-14", targetHours: 0 },
];
const need = (id: string, dows: number[]) => dows.map((d) => ({ shiftTypeId: id, shiftCode: id.toUpperCase(), dayKey: String(d), minCount: 1, preferredCount: 1, maxCount: 1 }));
const cell = (staffId: string, date: string, id = "one"): ScheduleAssignment => ({ staffId, date, shiftTypeId: id, code: id.toUpperCase(), isLocked: false, source: "manual" });
const favors = (id: string): ShiftEligibilityRule[] => [1, 2, 3, 4, 5].map((d) => ({ shiftTypeId: id, type: "eligible", strength: "preference", ...every(d) }) as ShiftEligibilityRule);
const target = (o: { minCount: number; maxCount: number | null }) => [{ shiftTypeId: "one", window: "month" as const, windowDays: null, windowCount: 1, strength: "rule" as const, ...o }] as ScheduleStaff["shiftMinimumTargets"];

function run({ pendingRequestMode, ...o }: Partial<AutoScheduleInput> & { pendingRequestMode?: "full" }) {
  const r = autoSchedule(withDayCaps({
    dates: WEEK, staff: [], shiftTypes: [OFF, ONE], existingAssignments: [], payPeriods: PPS.slice(1), balancePayPeriods: PPS.map(({ startDate, endDate }) => ({ startDate, endDate })),
    holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [], dayPreferences: [], historicalAssignments: [],
    staffingRequirements: need("one", [1, 2, 3, 4, 5]),
    schedulingPreferences: { prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2, fourDayWeekendWeight: 3, shiftBalanceFrom: "2025-05-18", pendingRequestMode },
    equityFactors: [], followRules: [], writableFrom: "2025-06-01", ...o,
  }));
  const count = (id: string, ...ids: string[]) => r.suggestions.filter((s) => s.staffId === id && ids.includes(s.shiftTypeId)).length;
  return { r, count, over: r.warnings.filter((w) => w.includes("over their FTE share")) };
}

describe("a shift shared by FTE (cards #1261, #1264)", () => {
  // Owed for the week: 2, 2 and 1.
  const three = () => [staff("half", { ftePercentage: 0.5, shiftEligibilityRules: favors("one") }), staff("a"), staff("b")];

  it("shares the week by FTE, whatever a Prefer rule says", () => {
    const { count, over } = run({ staff: three() });
    expect([count("half", "one"), count("a", "one"), count("b", "one")]).toEqual([1, 2, 2]);
    expect(over).toEqual([]);
    const off = run({ staff: three(), shiftTypes: [OFF, { ...ONE, shareLimit: false }] });
    expect(off.count("half", "one")).toBeGreaterThan(1); // without the limit the Prefer rule wins
  });

  it("goes over the share only when nobody else can cover, and says who", () => {
    const { r, count, over } = run({ staff: [staff("half", { ftePercentage: 0.5 }), staff("a", { shiftMinimumTargets: target({ minCount: 0, maxCount: 1 }) })] });
    expect(r.suggestions.filter((s) => s.shiftTypeId === "one")).toHaveLength(5); // every day covered
    expect([count("half", "one"), count("a", "one")]).toEqual([4, 1]);
    expect(over).toHaveLength(2); // owed 5/3: two fit, two are over
    expect(over.every((w) => w.startsWith("HALF:"))).toBe(true);
  });

  it("counts two linked shifts as one load", () => {
    const { count } = run({
      staff: [staff("a", { shiftEligibilityRules: [...favors("one"), ...favors("two")] }), staff("b")], shiftTypes: [OFF, ONE, TWO],
      dates: WEEK.slice(0, 4), staffingRequirements: [...need("one", [1, 3]), ...need("two", [2, 4])],
    });
    expect([count("a", "one", "two"), count("b", "one", "two")]).toEqual([2, 2]);
  });

  it("carries an earlier month over", () => {
    const past = [cell("a", "2025-05-19"), cell("a", "2025-05-20"), cell("b", "2025-05-21", "off")];
    const { count } = run({ staff: [staff("a"), staff("b")], historicalAssignments: past, dates: WEEK.slice(0, 4), staffingRequirements: need("one", [1, 2, 3, 4]) });
    expect([count("a", "one"), count("b", "one")]).toEqual([1, 3]); // a is one ahead from May, b one behind
    // An excess is owed back the same way: two ahead, a gets none of the four.
    const more = [...past, cell("a", "2025-05-22"), cell("a", "2025-05-23")];
    const owed = run({ staff: [staff("a"), staff("b")], historicalAssignments: more, dates: WEEK.slice(0, 4), staffingRequirements: need("one", [1, 2, 3, 4]) });
    expect([owed.count("a", "one"), owed.count("b", "one")]).toEqual([0, 4]);
  });

  it("gives someone who is away later their turn before they go", () => {
    // c is behind from May and off from Wednesday. By the whole week's share a and b are owed more, on days c can't work.
    const past = [cell("a", "2025-05-19"), cell("b", "2025-05-20"), cell("c", "2025-05-21", "off")];
    const off: ScheduleRequestData = { id: "r", staffId: "c", startDate: WEEK[2], endDate: WEEK[4], kind: "OFF", shiftTypeIds: [], leaveShiftTypeId: null, strength: "hard", status: "approved" };
    const { count } = run({ staff: [staff("a"), staff("b"), staff("c")], historicalAssignments: past, scheduleRequests: [off] });
    expect([count("a", "one"), count("b", "one"), count("c", "one")]).toEqual([2, 2, 1]);
  });

  it("lets a person's own hard minimum go over the share", () => {
    const { count } = run({ staff: [staff("half", { ftePercentage: 0.5, shiftMinimumTargets: target({ minCount: 3, maxCount: null }) }), staff("a"), staff("b")] });
    expect(count("half", "one")).toBe(3);
  });

  it("holds a preferred minimum to the share for every shift it places", () => {
    // Nothing needs covering, so nobody is owed more than a part of what is placed; the preference asks for three.
    const { count } = run({ staff: [staff("half", { ftePercentage: 0.5, shiftMinimumTargets: [{ ...target({ minCount: 3, maxCount: null })![0], strength: "preference" }] }), staff("a"), staff("b")], staffingRequirements: [] });
    expect(count("half", "one")).toBe(1);
  });

  it("judges a shift by the month it falls in, whatever the run needs in the next one", () => {
    // Four days of June and four weeks of July: half is owed 0.8 for June, and 4 more only in July.
    const JUNE = ["2025-06-23", "2025-06-24", "2025-06-25", "2025-06-26"];
    const JULY = Array.from({ length: 28 }, (_, i) => `2025-07-${String(i + 1).padStart(2, "0")}`);
    const asks: ScheduleRequestData[] = [{ id: "r", staffId: "half", startDate: JUNE[0], endDate: JUNE[3], kind: "REQUEST_SHIFT", shiftTypeIds: ["one"], leaveShiftTypeId: null, strength: "hard", status: "pending" }];
    const pp = { startDate: "2025-06-15", endDate: "2025-07-28" };
    const { r } = run({
      staff: three(), shiftTypes: [OFF, { ...ONE, shareRequestsOver: false }], dates: [...JUNE, ...JULY], scheduleRequests: asks, pendingRequestMode: "full",
      payPeriods: [{ ...pp, targetHours: 0 }], balancePayPeriods: [pp],
    });
    const mine = (m: string) => r.suggestions.filter((s) => s.staffId === "half" && s.shiftTypeId === "one" && s.date.startsWith(m)).length;
    expect(mine("2025-06")).toBe(1);
    expect(mine("2025-07")).toBeGreaterThan(1); // July has its own share
  });

  it("places a pending request over the share only where the shift allows it; an approved one always stands", () => {
    const wants = (status: "pending" | "approved"): ScheduleRequestData[] => ["2025-06-02", "2025-06-04"].map((d, i) => ({
      id: `r${i}`, staffId: "half", startDate: d, endDate: d, kind: "REQUEST_SHIFT", shiftTypeIds: ["one"], leaveShiftTypeId: null, strength: "hard", status,
    }));
    const ask = (status: "pending" | "approved", shareRequestsOver: boolean) =>
      run({ staff: three(), shiftTypes: [OFF, { ...ONE, shareRequestsOver }], scheduleRequests: wants(status), pendingRequestMode: "full" });
    expect(ask("pending", true).count("half", "one")).toBe(2);
    expect(ask("approved", false).count("half", "one")).toBe(2);
    const kept = ask("pending", false);
    expect(kept.count("half", "one")).toBe(1);
    expect(kept.over).toEqual(["HALF: request for ONE on 2025-06-04 stays pending — it would take them over their FTE share"]);
  });

  it("counts a weekend worked as a pair as one shift or two", () => {
    // One paired weekend and four people: 0.25 each when it counts as one, 0.5 when it counts as two.
    const weekend = (pairedWeekendCount: number, past: ScheduleAssignment[] = []) => run({
      staff: ["a", "b", "c", "d"].map((id) => staff(id)), shiftTypes: [OFF, { ...ONE, weekendPaired: true, pairedWeekendCount }],
      dates: ["2025-06-07", "2025-06-08"], staffingRequirements: need("one", [6, 0]), historicalAssignments: past,
    });
    for (const n of [1, 2]) {
      const { r, over } = weekend(n);
      expect(new Set(r.suggestions.filter((s) => s.shiftTypeId === "one").map((s) => s.staffId)).size).toBe(1); // one person, both days
      expect(over).toHaveLength(n - 1); // two shifts at once is over anyone's half share: covered, and said
    }
  });

  describe("with hours to fill", () => {
    const HPPS = [PPS[0], { ...PPS[1], targetHours: 80 }];
    const FILL = shift("fill", { isFillShift: true, countsTowardFte: true, defaultHours: 8 });
    const LONG = { ...ONE, defaultHours: 12, countsTowardFte: true };
    const TEN = ["2025-06-02", "2025-06-03", "2025-06-04", "2025-06-05", "2025-06-06", "2025-06-09", "2025-06-10", "2025-06-11", "2025-06-12", "2025-06-13"];
    const el = { eligibleShiftTypeIds: ["one", "fill", "off"] };
    const long = (people: ScheduleStaff[], o: Parameters<typeof run>[0] = {}) =>
      run({ staff: people, shiftTypes: [OFF, LONG, FILL], payPeriods: [HPPS[1]], dates: TEN, staffingRequirements: need("one", [1, 3]), ...o });

    const needsIt = (over: string[], id: string) => over.filter((w) => w.startsWith(`${id.toUpperCase()}:`) && w.endsWith("they need it for their hours"));

    it("gives a part-timer a second one over the share to make their hours come out, and never more", () => {
      // 24 h to work and one 12 h shift already held: only another 12 h shift lands on 24, though they are owed 0.36.
      const { r, count, over } = long([staff("part", { ...el, ftePercentage: 0.3 }), staff("a", el), staff("b", el), staff("c", el)], { existingAssignments: [{ ...cell("part", "2025-06-02"), isLocked: true }] });
      expect([count("part", "one"), count("part", "fill")]).toEqual([1, 0]);
      expect(needsIt(over, "part")).toHaveLength(1);
      expect(r.suggestions.filter((s) => s.shiftTypeId === "one")).toHaveLength(3); // the other three days are covered
    });

    it("finishes over the share a pair whose first shift was last month", () => {
      const pp = { startDate: "2025-05-25", endDate: "2025-06-07" };
      const { count, over } = long([staff("part", { ...el, ftePercentage: 0.3 }), staff("a", el), staff("b", el), staff("c", el)], {
        payPeriods: [{ ...pp, targetHours: 80 }], balancePayPeriods: [{ startDate: "2025-05-11", endDate: "2025-05-24" }, pp], dates: WEEK,
        existingAssignments: [{ ...cell("part", "2025-05-30"), isLocked: true }], historicalAssignments: ["a", "b", "c"].map((id) => cell(id, "2025-05-30", "off")),
      });
      expect([count("part", "one"), count("part", "fill")]).toEqual([1, 0]); // 24 of 24 h
      expect(needsIt(over, "part")).toHaveLength(1);
    });

    it("gives a whole pair over the share to someone whose open days can't reach their hours with fill shifts", () => {
      // 40 h on four days: 32 h of fill, or two long shifts and two fill. Everyone's pair is over a share here.
      const four = [1, 3].map((d) => ({ type: "available" as const, strength: "rule" as const, ...every(d) }));
      const pair = (o: Partial<ScheduleStaff>) => long([staff("few", { ...el, ftePercentage: 0.5, ...o }), ...["a", "b", "c", "d"].map((id) => staff(id, el))]);
      const { count, over } = pair({ availabilityRules: four });
      expect([count("few", "one"), count("few", "fill")]).toEqual([2, 2]);
      expect(needsIt(over, "few")).toHaveLength(1);
      expect(pair({}).count("few", "one")).toBe(0); // with every day open, fill days reach the hours
    });

    it("keeps a pending request over the share pending when the person's hours don't need it", () => {
      const asks: ScheduleRequestData[] = ["2025-06-02", "2025-06-04"].map((d, i) => ({ id: `r${i}`, staffId: "half", startDate: d, endDate: d, kind: "REQUEST_SHIFT", shiftTypeIds: ["one"], leaveShiftTypeId: null, strength: "hard", status: "pending" }));
      const { count, over } = long([staff("half", { ...el, ftePercentage: 0.3 }), staff("a", el), staff("b", el)], {
        shiftTypes: [OFF, { ...LONG, defaultHours: 16, shareRequestsOver: false }, FILL], scheduleRequests: asks, pendingRequestMode: "full",
      });
      expect(count("half", "one")).toBe(1);
      expect(over).toContain("HALF: request for ONE on 2025-06-04 stays pending — it would take them over their FTE share");
    });

    it("goes over the share with fill days only up to the target", () => {
      // The fill shift itself is shared: a very small part of it is owed, so a second day is over.
      const days = (hours: number) => long([staff("tiny", { ...el, ftePercentage: 0.05, fixedHoursPerPp: hours }), staff("a", el), staff("b", el)], {
        shiftTypes: [OFF, LONG, { ...FILL, shareLimit: true }], staffingRequirements: [],
      });
      expect(days(16).count("tiny", "fill")).toBe(2);
      expect(needsIt(days(16).over, "tiny")).toHaveLength(1);
      expect(days(14).count("tiny", "fill")).toBe(1); // 8 of 14 h: a second day would be 2 h past the target
    });

    it("judges a pair of long shifts whole", () => {
      // Owed 4 × 0.3 / 2.3 = 0.52: one would fit, the pair would be 1.48 over.
      const { count, over } = long([staff("part", { ...el, ftePercentage: 0.3, shiftEligibilityRules: favors("one") }), staff("a", el), staff("b", el)]);
      expect([count("part", "one"), count("a", "one"), count("b", "one")]).toEqual([0, 2, 2]);
      expect(over).toEqual([]);
    });

    it("goes over the share in an hours repair only when no exchange inside the share reaches the hours", () => {
      // Three days, one 16 h shift each. part is owed 0.9 and holds one, 8 h short: a second would leave them 1.1 over.
      const fixed = (id: string, ftePercentage: number, fixedHoursPerPp: number) => staff(id, { ...el, ftePercentage, fixedHoursPerPp });
      const ALT = { ...LONG, id: "alt", code: "ALT", name: "alt", defaultHours: 16, shareLimit: false };
      const swap = (alt: boolean) => long([fixed("part", 0.3, 40), fixed("b", 0.35, 20), fixed("c", 0.35, 20)].map((p) => ({ ...p, eligibleShiftTypeIds: ["one", "alt", "fill", "off"] })), {
        shiftTypes: [OFF, { ...LONG, defaultHours: 16 }, ALT, FILL], dates: TEN.slice(0, 3), staffingRequirements: alt ? [...need("one", [1, 3]), ...need("alt", [2])] : need("one", [1, 2, 3]),
        existingAssignments: [{ ...cell("part", "2025-06-02"), isLocked: true }],
      });
      const only = swap(false), other = swap(true);
      expect(only.count("part", "one")).toBe(1);
      expect(needsIt(only.over, "part")).toHaveLength(1);
      expect([other.count("part", "one"), other.count("part", "alt")]).toEqual([0, 1]);
    });
  });

  it("judges a limited follower with the shift that brings it", () => {
    // ONE brings TWO the next day, and both count together: each ONE is two of the load.
    const { count } = run({
      staff: three(), shiftTypes: [OFF, ONE, { ...TWO, schedulePriority: null }], dates: WEEK.slice(0, 4), staffingRequirements: need("one", [1, 3]),
      requiredFollowers: [{ sourceShiftId: "one", followerShiftId: "two", scope: "each_day", countsTowardTargets: true }],
    });
    expect([count("half", "one", "two"), count("a", "one", "two"), count("b", "one", "two")]).toEqual([0, 2, 2]);
  });

  it("keeps the share after a request step, with a standing shift placed next", () => {
    // The request step reads the shares; the standing shift is then written before anything reads them again.
    const { r } = run({
      staff: three(), shiftTypes: [OFF, { ...ONE, shareRequestsOver: false }, { ...TWO, shareLimit: false, shareWithShiftId: null }], pendingRequestMode: "full",
      scheduleRequests: [{ id: "r", staffId: "a", startDate: WEEK[0], endDate: WEEK[0], kind: "REQUEST_SHIFT", shiftTypeIds: ["one"], leaveShiftTypeId: null, strength: "hard", status: "pending" }],
      standingCommitments: [{ staffId: "b", shiftTypeId: "two", ...every(2) }],
    });
    expect(r.suggestions.some((s) => s.staffId === "b" && s.date === WEEK[1] && s.shiftTypeId === "two")).toBe(true);
    expect(r.suggestions.filter((s) => s.shiftTypeId === "one")).toHaveLength(5);
  });

  describe("days a holiday rule keeps together", () => {
    const rule = (second: string) => [{ id: "h", name: "Long weekend", holidayTypeId: "t", sortOrder: 0, days: [{ offset: 0, shiftTypeId: "one" }, { offset: 2, shiftTypeId: second }] }];
    const group = (o: Partial<AutoScheduleInput>) => run({
      dates: WEEK.slice(0, 3), staffingRequirements: [...need("one", [3]), { ...need("one", [1])[0], dayKey: "holiday" }], holidays: [{ date: WEEK[0], holidayTypeId: "t" }], holidayRules: rule("one"), ...o,
    });
    const ahead = [cell("a", "2025-05-19"), cell("a", "2025-05-20"), cell("b", "2025-05-21", "off")];

    it("go to whoever is owed most, whatever a Prefer rule says", () => {
      const people = [staff("a", { shiftEligibilityRules: favors("one") }), staff("b")];
      const { count } = group({ staff: people, historicalAssignments: ahead });
      expect([count("a", "one"), count("b", "one")]).toEqual([0, 2]);
      expect(group({ staff: people, historicalAssignments: ahead, shiftTypes: [OFF, { ...ONE, shareLimit: false }] }).count("a", "one")).toBe(2);
    });

    it("go over the share together only when nobody has room, and the warning says who", () => {
      const { r, over } = group({ staff: ["a", "b", "c", "d"].map((id) => staff(id)) }); // owed 0.5 each: the two days are 1.5 over
      expect(r.suggestions.filter((s) => s.step === "holiday-rule")).toHaveLength(2);
      expect(over).toEqual([expect.stringContaining("ONE on 2025-06-02/2025-06-04 is over their FTE share")]);
    });

    it("are judged as one when they are two shifts counted together", () => {
      const { over } = group({
        staff: ["a", "b", "c", "d"].map((id) => staff(id)), shiftTypes: [OFF, ONE, TWO], holidayRules: rule("two"),
        staffingRequirements: [{ ...need("one", [1])[0], dayKey: "holiday" }, ...need("two", [3])],
      });
      expect(over).toHaveLength(1); // each day alone would fit; both are 1.5 over
      expect(over[0]).toContain("ONE on 2025-06-02, TWO on 2025-06-04");
    });
  });
});
