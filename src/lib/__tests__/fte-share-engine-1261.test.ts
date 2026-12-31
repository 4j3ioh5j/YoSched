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

  it("lets earlier months decide only between people level this month", () => {
    // a is far ahead from May, b behind. Four days, two each: May decides who goes first, never how many.
    const past = [...["19", "20", "22", "23"].map((d) => cell("a", `2025-05-${d}`)), cell("b", "2025-05-21", "off")];
    const four = { dates: WEEK.slice(0, 4), staffingRequirements: need("one", [1, 2, 3, 4]) };
    const { r, count } = run({ staff: [staff("a"), staff("b")], historicalAssignments: past, ...four });
    expect([count("a", "one"), count("b", "one")]).toEqual([2, 2]);
    expect(r.suggestions.find((s) => s.date === WEEK[0] && s.shiftTypeId === "one")!.staffId).toBe("b");
    // An odd day out goes to the one owed from May.
    const three = run({ staff: [staff("a"), staff("b")], historicalAssignments: past, dates: WEEK.slice(0, 3), staffingRequirements: need("one", [1, 2, 3]) });
    expect([three.count("a", "one"), three.count("b", "one")]).toEqual([1, 2]);
    // Not level this month (b holds Monday, of three due): on Tuesday May has no say.
    const late = run({ staff: [staff("a"), staff("b")], historicalAssignments: past, existingAssignments: [{ ...cell("b", WEEK[0]), isLocked: true }], dates: [...WEEK, "2025-06-09"] });
    expect(late.r.suggestions.find((s) => s.date === WEEK[1] && s.shiftTypeId === "one")!.staffId).toBe("a");
  });

  it("never gives someone more than this month's share for what earlier months owe them (card #1301)", () => {
    // b and c took all of May's eight; a, there every day, is owed almost three from it. Six days, two each.
    const past = ["19", "20", "21", "22"].flatMap((d) => [cell("b", `2025-05-${d}`), cell("c", `2025-05-${d}`)]);
    const { count } = run({ staff: [staff("a"), staff("b"), staff("c")], historicalAssignments: [...past, cell("a", "2025-05-19", "off")], dates: [...WEEK, "2025-06-09"] });
    expect(["a", "b", "c"].map((id) => count(id, "one"))).toEqual([2, 2, 2]);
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

  describe("a hard minimum whose window ends in this run goes first (card #1302)", () => {
    // One shift, on Wednesday June 4. `now` needs one by Sunday June 8; `later` has all of June and is owed more (from May).
    const LONG_WEEK = [...WEEK, "2025-06-07", "2025-06-08"];
    const least = (...t: ["week" | "month", number][]) => ({ shiftMinimumTargets: t.flatMap(([window, minCount]) => target({ minCount, maxCount: null })!.map((x) => ({ ...x, window }))) });
    const who = (now: Partial<ScheduleStaff>, later: Partial<ScheduleStaff>, o: Partial<AutoScheduleInput> = {}) => run({
      staff: [staff("later", later), staff("now", now)], dates: LONG_WEEK, staffingRequirements: need("one", [3]),
      historicalAssignments: [cell("now", "2025-05-19"), cell("now", "2025-05-20"), cell("later", "2025-05-21", "off")], ...o,
    }).r.suggestions.filter((s) => s.shiftTypeId === "one" && s.step !== "min-target").map((s) => s.staffId); // the minimum pass may add one on a day that needs none

    it("before someone equally short who has until later, and before someone further short", () => {
      expect(who(least(["week", 1]), least(["month", 1]))).toEqual(["now"]);
      expect(who(least(["week", 1]), least(["month", 2]))).toEqual(["now"]);
    });

    it("only when its window ends by the run's last day", () => {
      expect(who(least(["week", 1]), least(["month", 1]), { dates: LONG_WEEK.slice(0, 6) })).toEqual(["later"]);
    });

    it("judges each of a person's minimums by its own window", () => {
      expect(who(least(["month", 1], ["week", 1]), least(["month", 1]))).toEqual(["now"]);
      // Monday's shift met the week's minimum of `later`; what they still miss has until the end of June.
      const met = { existingAssignments: [{ ...cell("later", "2025-06-02"), isLocked: true }], staffingRequirements: need("one", [1, 3]) };
      expect(who(least(["week", 1]), least(["week", 1], ["month", 3]), met)).toEqual(["now"]);
    });

    it("also for days a holiday rule keeps together, when any of them counts for it", () => {
      const o = {
        staffingRequirements: [...need("one", [3]), { ...need("one", [1])[0], dayKey: "holiday" }], holidays: [{ date: WEEK[0], holidayTypeId: "t" }],
        holidayRules: [{ id: "h", name: "Long weekend", holidayTypeId: "t", sortOrder: 0, days: [{ offset: 0, shiftTypeId: "one" }, { offset: 2, shiftTypeId: "one" }] }],
      };
      expect(who(least(["week", 2]), least(["month", 2]), o)).toEqual(["now", "now"]);
      expect(who(least(["week", 2]), least(["month", 2]), { ...o, dates: LONG_WEEK.slice(0, 6) })).toEqual(["later", "later"]);
    });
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
    // What the run places in June breaks July's first tie: whoever got June's four goes second.
    const first = (busy: string) => run({
      staff: [staff("a"), staff("b")], dates: [...JUNE, ...JULY], payPeriods: [{ ...pp, targetHours: 0 }], balancePayPeriods: [pp],
      scheduleRequests: JUNE.map((d, i) => ({ ...asks[0], id: `j${i}`, staffId: busy, startDate: d, endDate: d, status: "approved" as const })),
    }).r.suggestions.find((s) => s.date === "2025-07-01" && s.shiftTypeId === "one")!.staffId;
    expect([first("a"), first("b")]).toEqual(["b", "a"]);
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

    it("finishes a pair whose first shift was last month, which doesn't count against this month", () => {
      const pp = { startDate: "2025-05-25", endDate: "2025-06-07" };
      const { count, over } = long([staff("part", { ...el, ftePercentage: 0.3 }), staff("a", el), staff("b", el), staff("c", el)], {
        payPeriods: [{ ...pp, targetHours: 80 }], balancePayPeriods: [{ startDate: "2025-05-11", endDate: "2025-05-24" }, pp], dates: WEEK,
        existingAssignments: [{ ...cell("part", "2025-05-30"), isLocked: true }], historicalAssignments: ["a", "b", "c"].map((id) => cell(id, "2025-05-30", "off")),
      });
      expect([count("part", "one"), count("part", "fill")]).toEqual([1, 0]); // 24 of 24 h
      expect(over).toEqual([]); // one shift in June, owed 0.45: not a whole shift over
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

    // June 7 and 8 are a weekend. c has Monday's shift, so for the weekend a is owed 0.6 more than b (FTE 0.3); a is ahead from May.
    const weekend = (o: Partial<ScheduleStaff>, more: ScheduleStaff[] = []) => run({
      staff: [staff("a", o), staff("b", { ftePercentage: 0.3, ...o }), staff("c"), ...more], shiftTypes: [OFF, { ...ONE, weekendPaired: true }],
      dates: ["2025-06-02", "2025-06-03", "2025-06-04", "2025-06-05", "2025-06-06", "2025-06-07", "2025-06-08"],
      existingAssignments: [{ ...cell("c", "2025-06-02"), isLocked: true }], historicalAssignments: [...ahead, cell("c", "2025-05-19"), cell("c", "2025-05-20")],
      staffingRequirements: [...need("one", [0, 1]), { ...need("one", [1])[0], dayKey: "holiday" }], holidays: [{ date: "2025-06-07", holidayTypeId: "t" }],
      holidayRules: [{ id: "h", name: "Long weekend", holidayTypeId: "t", sortOrder: 0, days: [{ offset: 0, shiftTypeId: "one" }, { offset: 1, shiftTypeId: "one" }] }],
    }).r.suggestions.filter((s) => s.step === "holiday-rule").map((s) => s.staffId);

    it("count a paired weekend as one shift when they ask who is level this month (card #1301)", () => {
      expect(weekend({})).toEqual(["b", "b"]); // each day counted, the gap would be 1.2 and a would go first
    });

    it("compare people only with those equal on what comes first (card #1301)", () => {
      // big is owed far more this month, but a and b have a hard minimum: they are level with each other.
      expect(weekend({ shiftMinimumTargets: target({ minCount: 2, maxCount: null }) }, [staff("big", { ftePercentage: 3 })])).toEqual(["b", "b"]);
    });

    it("judge who is level on the first of their days (card #1301)", () => {
      // a can't work Tuesday, when three are needed: level with b on Monday, but not by Wednesday. a is owed from May.
      const mon = { availabilityRules: [0, 1, 3, 4, 5, 6].map((d) => ({ type: "available" as const, strength: "rule" as const, ...every(d) })) };
      const { r } = group({
        staff: [staff("a", mon), staff("b"), staff("c")], dates: WEEK, historicalAssignments: [cell("b", "2025-05-19"), cell("b", "2025-05-20"), cell("c", "2025-05-19"), cell("c", "2025-05-20"), cell("a", "2025-05-21", "off")],
        staffingRequirements: [{ ...need("one", [1])[0], dayKey: "holiday" }, ...need("one", [2, 3, 4, 5]).map((n) => ({ ...n, minCount: 3, preferredCount: 3, maxCount: 3 }))],
      });
      expect(r.suggestions.filter((s) => s.step === "holiday-rule").map((s) => s.staffId)).toEqual(["a", "a"]);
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

  // Card #1266: how the share works, each a setting of the shift. Every test also runs with it off.
  describe("the settings of the share (card #1266)", () => {
    const on = (o: Partial<TestShift>) => ({ shiftTypes: [OFF, { ...ONE, ...o }] });
    const only = (...dows: number[]) => ({ availabilityRules: dows.map((d) => ({ type: "available" as const, strength: "rule" as const, ...every(d) })) });
    const preferred = (o: { minCount: number; maxCount: number | null }) => target(o)!.map((t) => ({ ...t, strength: "preference" as const }));
    const wants = (staffId: string, ...days: string[]): ScheduleRequestData[] => days.map((d, i) => ({ id: `${staffId}${i}`, staffId, startDate: d, endDate: d, kind: "REQUEST_SHIFT", shiftTypeIds: ["one"], leaveShiftTypeId: null, strength: "hard", status: "approved" }));
    const taken = (staffId: string, n: number) => Array.from({ length: n }, (_, i) => cell(staffId, `2025-05-${19 + i}`));

    it("over the whole month: someone who can take it on one weekday gets their FTE part of every day", () => {
      const month = Array.from({ length: 30 }, (_, i) => `2025-06-${String(i + 1).padStart(2, "0")}`);
      const pp = { startDate: "2025-06-01", endDate: "2025-06-30" };
      const june = (shareAllDays: boolean, people: ScheduleStaff[], scheduleRequests: ScheduleRequestData[] = []) => run({ staff: people, scheduleRequests, ...on({ shareAllDays }), dates: month, payPeriods: [{ ...pp, targetHours: 0 }], balancePayPeriods: [pp] });
      // 21 days: 0.3 of 2.3 is 2.7 of them, and only 0.5 of the four Tuesdays.
      const few = () => [staff("few", { ftePercentage: 0.3, ...only(2) }), staff("a"), staff("b")];
      expect(june(true, few()).count("few", "one")).toBeGreaterThanOrEqual(2);
      expect(june(false, few()).count("few", "one")).toBeLessThanOrEqual(1);
      // Someone who can't take it on any day of the month is owed nothing: the rest is one person's fair share.
      const never = june(true, [staff("never", { availabilityRules: [] }), staff("a")]);
      expect(never.count("a", "one")).toBe(21);
      expect(never.over).toEqual([]);
      // The same when every day they could take it is an approved day off.
      const away = june(true, [staff("few", only(2)), staff("a")], ["2025-06-03", "2025-06-10", "2025-06-17", "2025-06-24"].map((d, i) => ({ id: `off${i}`, staffId: "few", startDate: d, endDate: d, kind: "OFF", shiftTypeIds: [], leaveShiftTypeId: null, strength: "hard", status: "approved" })));
      expect(away.count("a", "one")).toBe(21);
      expect(away.over).toEqual([]);
    });

    it("preferred numbers first: a preferred minimum is met over the share, and a preferred maximum is kept while someone else can", () => {
      const half = () => [staff("half", { ftePercentage: 0.5, shiftMinimumTargets: preferred({ minCount: 3, maxCount: null }) }), staff("a"), staff("b")];
      expect(run({ staff: half(), ...on({ sharePreferredFirst: true }), staffingRequirements: [] }).count("half", "one")).toBe(3);
      // a is behind from May and owed 2.3 this week, and would rather have one at most.
      const past = [...taken("b", 1), cell("c", "2025-05-20"), cell("a", "2025-05-21", "off")];
      const most = (sharePreferredFirst: boolean) => run({ staff: [staff("a", { shiftMinimumTargets: preferred({ minCount: 0, maxCount: 1 }) }), staff("b"), staff("c")], ...on({ sharePreferredFirst }), historicalAssignments: past });
      expect(most(true).count("a", "one")).toBe(1);
      expect(most(false).count("a", "one")).toBe(2);
    });

    it("preferred numbers first: also for the days a holiday rule keeps together", () => {
      const group = (sharePreferredFirst: boolean) => run({
        staff: [staff("a", { shiftMinimumTargets: preferred({ minCount: 2, maxCount: null }) }), staff("b")], ...on({ sharePreferredFirst }), dates: WEEK.slice(0, 3),
        staffingRequirements: [...need("one", [3]), { ...need("one", [1])[0], dayKey: "holiday" }], holidays: [{ date: WEEK[0], holidayTypeId: "t" }],
        holidayRules: [{ id: "h", name: "Long weekend", holidayTypeId: "t", sortOrder: 0, days: [{ offset: 0, shiftTypeId: "one" }, { offset: 2, shiftTypeId: "one" }] }],
        historicalAssignments: [...taken("a", 2), cell("b", "2025-05-21", "off")], // b is owed more
      });
      const holders = (x: ReturnType<typeof run>) => x.r.suggestions.filter((s) => s.step === "holiday-rule").map((s) => s.staffId);
      expect(holders(group(true))).toEqual(["a", "a"]);
      expect(holders(group(false))).toEqual(["b", "b"]);
    });

    it("few days first: the last possible day goes to someone due one, before someone owed more", () => {
      // Owed 1.3 each for the week; few is ahead from May, so without the setting a tie goes to someone else.
      const week = (shareFewDaysFirst: boolean, held: ScheduleAssignment[] = []) => run({
        staff: [staff("few", only(2)), staff("a"), staff("b")], ...on({ shareAllDays: true, shareFewDaysFirst }), dates: WEEK.slice(0, 4), staffingRequirements: need("one", [1, 2, 3, 4]),
        historicalAssignments: [...taken("few", 2), cell("a", "2025-05-21", "off"), cell("b", "2025-05-21", "off")], existingAssignments: held,
      });
      expect(week(true).count("few", "one")).toBe(1);
      expect(week(false).count("few", "one")).toBe(0);
      expect(week(true, [{ ...cell("few", WEEK[0]), isLocked: true }]).count("few", "one")).toBe(0); // has one already, due none: no turn to lose
    });

    it("extra requests: next month they only decide between people owed the same", () => {
      // May's shifts were owed to a, b and c alike; c is away this week. One day to give, a and b level this month.
      const first = (shareExtraRequestsTie: boolean, had: { a: number; b: number; c?: number }, asked = true, bFte = 1) => run({
        staff: [staff("a"), staff("b", { ftePercentage: bFte }), staff("c")], ...on({ shareExtraRequestsTie }), dates: WEEK.slice(0, 1), staffingRequirements: need("one", [1]),
        historicalAssignments: [...taken("a", had.a), ...taken("b", had.b), ...taken("c", had.c ?? 0), cell("c", "2025-05-24", "off")],
        scheduleRequests: [
          ...(asked ? wants("a", ...taken("a", had.a).map((c) => c.date)) : []),
          { id: "off", staffId: "c", startDate: WEEK[0], endDate: WEEK[4], kind: "OFF", shiftTypeIds: [], leaveShiftTypeId: null, strength: "hard", status: "approved" },
        ],
      }).r.suggestions.find((s) => s.shiftTypeId === "one")!.staffId;
      const more = { a: 5, b: 4 }; // three each were due: two of a's are extra, and b has one too many
      expect(first(true, more)).toBe("a");
      expect(first(false, more)).toBe("b");
      expect(first(true, more, false)).toBe("b"); // extra nobody asked for still counts
      // Due 4 and 2 in May: without a's extra one they are even, and then the extra decides, though a is owed more today.
      expect(first(true, { a: 5, b: 2, c: 3 }, true, 0.5)).toBe("b");
      // A run into July: June's seven are placed, four of them a's and two of those asked for. A fifth nobody asked for is
      // over a's June share, though the discount for extra requests would even it out (card #1302).
      const june = [...WEEK, "2025-06-09", "2025-06-10"];
      const more5 = run({
        staff: [staff("a", { shiftMinimumTargets: target({ minCount: 5, maxCount: null })!.map((t) => ({ ...t, strength: "preference" as const })) }), staff("b")], ...on({ shareExtraRequestsTie: true }),
        dates: [...june, "2025-07-01"], payPeriods: [], balancePayPeriods: [...PPS, { startDate: "2025-06-15", endDate: "2025-06-28" }, { startDate: "2025-06-29", endDate: "2025-07-12" }].map(({ startDate, endDate }) => ({ startDate, endDate })),
        staffingRequirements: need("one", [1, 2, 3, 4, 5]).map((n) => ({ ...n, maxCount: 2 })), scheduleRequests: wants("a", ...june.slice(0, 2)),
        existingAssignments: june.map((d, i) => ({ ...cell(i < 4 ? "a" : "b", d), isLocked: true })),
      });
      expect(more5.r.suggestions.filter((q) => q.staffId === "a" && q.shiftTypeId === "one" && q.date < "2025-07-01")).toEqual([]);
    });

    describe("a single long shift for exact hours", () => {
      const FILL = shift("fill", { isFillShift: true, countsTowardFte: true, defaultHours: 8 });
      const LONG = { ...ONE, defaultHours: 12, countsTowardFte: true };
      const el = { eligibleShiftTypeIds: ["one", "fill", "off"] };
      const TEN = [...WEEK, "2025-06-09", "2025-06-10", "2025-06-11", "2025-06-12", "2025-06-13"];
      // 36 h: one long shift and three fill days. Without a long one, 4 h can't be filled.
      const odd = (id: string, o: Partial<ScheduleStaff> = {}) => staff(id, { ...el, ftePercentage: 0.45, fixedHoursPerPp: 36, ...o });
      const long = (people: ScheduleStaff[], singleForHours: boolean, dows: number[], o: Partial<AutoScheduleInput> = {}) =>
        run({ staff: people, shiftTypes: [OFF, { ...LONG, singleForHours }, FILL], payPeriods: [{ ...PPS[1], targetHours: 80 }], dates: TEN, staffingRequirements: need("one", dows), ...o });
      const hours = (x: ReturnType<typeof run>, id: string) => 12 * x.count(id, "one") + 8 * x.count(id, "fill");
      const behind = (...ids: string[]) => ids.map((id) => cell(id, "2025-05-21", "off"));

      it("two people who each need one share a pair's days, when both are ahead of whoever would get the pair", () => {
        const people = () => [odd("s"), odd("t"), staff("a", el), staff("b", el)];
        const past = { historicalAssignments: [...taken("a", 3), ...taken("b", 3), ...behind("s", "t")] };
        const x = long(people(), true, [1], past);
        expect([x.count("s", "one"), x.count("t", "one"), hours(x, "s"), hours(x, "t")]).toEqual([1, 1, 36, 36]);
        const how = (y: ReturnType<typeof run>) => y.r.suggestions.filter((q) => q.shiftTypeId === "one").map((q) => q.reason);
        expect(how(x)).toEqual(["ONE (single, makes the hours exact)", "ONE (single, makes the hours exact)"]);
        expect(how(long(people(), false, [1], past)).join()).toMatch(/paired dist/); // off: one person's pair (which a later hours repair may split)
        // With only one such person the pair stays whole.
        const one = long([odd("s"), staff("a", el), staff("b", el)], true, [1], { historicalAssignments: [...taken("a", 3), ...taken("b", 3), ...behind("s")] });
        expect(how(one)).toEqual([expect.stringContaining("paired dist"), expect.stringContaining("paired dist")]);
      });

      it("a day no pair can use goes to the person it fits", () => {
        const three = { dates: TEN.slice(0, 5) }; // Monday, Wednesday, Friday
        const people = () => [odd("s"), staff("a", el), staff("b", el)];
        const x = long(people(), true, [1, 3, 5], { ...three, historicalAssignments: [...taken("s", 3), ...behind("a", "b")] });
        expect(x.count("s", "one")).toBe(1);
        expect([x.count("a", "one"), x.count("b", "one")].sort()).toEqual([0, 2]);
        const off = long(people(), false, [1, 3, 5], { ...three, historicalAssignments: [...taken("s", 3), ...behind("a", "b")] });
        expect(off.count("s", "one")).toBe(0);
      });

      it("never takes one of the only two days the next person can pair", () => {
        // a can pair Monday and Wednesday only; s fits Monday only, and is owed more.
        const x = long([odd("s", only(1)), staff("a", { ...el, ...only(1, 2, 3, 4) }), staff("b", { ...el, ...only(5) })], true, [1, 3, 5], { dates: TEN.slice(0, 5), historicalAssignments: [...taken("a", 3), ...behind("s")] });
        expect([x.count("a", "one"), x.count("s", "one")]).toEqual([2, 0]);
      });

      it("never costs anyone a hard minimum: neither a pair they need whole, nor a day no pair can use", () => {
        // Both are odd, but s must have two: the pair is not split.
        const pair = long([odd("s", { shiftMinimumTargets: target({ minCount: 2, maxCount: null }) }), odd("t")], true, [1], { historicalAssignments: behind("s", "t") });
        expect([pair.count("s", "one"), pair.count("t", "one")]).toEqual([2, 0]);
        // One day only: h must have one, s would come out exact with it and is owed more.
        const day = long([odd("s"), staff("h", { ...el, shiftMinimumTargets: target({ minCount: 1, maxCount: null }) })], true, [1], { dates: TEN.slice(0, 5), historicalAssignments: behind("s", "h") });
        expect([day.count("s", "one"), day.count("h", "one")]).toEqual([0, 1]);
      });

      // June 30 and July 7 in one pay period: each month has its own minimum.
      const ends = { startDate: "2025-06-29", endDate: "2025-07-12" };
      const across = (people: ScheduleStaff[], singleForHours: boolean, o: Partial<AutoScheduleInput> = {}) => {
        const x = long(people, singleForHours, [1], {
          payPeriods: [{ ...ends, targetHours: 80 }], balancePayPeriods: [...PPS.map(({ startDate, endDate }) => ({ startDate, endDate })), { startDate: "2025-06-15", endDate: "2025-06-28" }, ends],
          dates: ["2025-06-30", "2025-07-01", "2025-07-02", "2025-07-03", "2025-07-04", "2025-07-07", "2025-07-08", "2025-07-09", "2025-07-10", "2025-07-11"], writableFrom: ends.startDate, ...o,
        });
        return ["2025-06-30", "2025-07-07"].map((d) => x.r.suggestions.filter((q) => q.date === d && q.shiftTypeId === "one").map((q) => q.staffId).join());
      };
      const monthly = (id: string) => odd(id, { shiftMinimumTargets: target({ minCount: 1, maxCount: null }) });

      it("judges a hard minimum in each window the pair's days fall in", () => {
        expect(across([monthly("s"), odd("t")], false)).toEqual(["s", "s"]);
        expect(across([monthly("s"), odd("t")], true)).toEqual(["s", "s"]);
        // With one each they both have what they must: s June (July is met later that month), t the other day.
        const later = { historicalAssignments: [cell("s", "2025-07-21")] };
        expect(across([monthly("s"), odd("t")], true, later)).toEqual(["s", "t"]);
        expect(across([odd("t"), monthly("s")], true, later)).toEqual(["s", "t"]);
      });

      it("never splits a pair when that costs the person who would get it one of their hard minimums", () => {
        // s would get June 30 and July 10, one for each month. t needs two a week, more than s needs on June 30.
        const weekly = odd("t", { ...only(1, 2, 4), shiftMinimumTargets: target({ minCount: 2, maxCount: null })!.map((x) => ({ ...x, window: "week" as const })) });
        const o = { staffingRequirements: need("one", [1, 4]), shiftTypes: [OFF, { ...LONG, shareLimit: false, singleForHours: true }, FILL], historicalAssignments: [...taken("s", 3), ...taken("t", 2)] };
        expect(across([monthly("s"), weekly], true, o)).toEqual(["s", "t"]);
      });

      // Card #1267: placed by hours, a single can sit on the only day that would have met someone's hard minimum.
      describe("passes a shift on to whoever's hard minimum needs it", () => {
        const weekdays = (...d: number[]) => ({ availabilityRules: d.map((x) => ({ type: "available" as const, strength: "rule" as const, ...every(x) })) });
        const least = (minCount: number, window: "week" | "pay_period" | "month") => ({ shiftMinimumTargets: target({ minCount, maxCount: null })!.map((t) => ({ ...t, window })) });
        const spring = (id: string, n: number) => [...Array.from({ length: n }, (_, i) => cell(id, `2025-05-${19 + i}`)), cell(id, "2025-05-26", "off")];
        const days = (people: ScheduleStaff[], dows: number[], o: Partial<AutoScheduleInput> = {}) => {
          const x = long(people, true, dows, {
            shiftTypes: [OFF, { ...LONG, shareLimit: false, singleForHours: true }, FILL], payPeriods: [{ ...ends, targetHours: 80 }],
            balancePayPeriods: [...PPS.map(({ startDate, endDate }) => ({ startDate, endDate })), { startDate: "2025-06-15", endDate: "2025-06-28" }, ends],
            dates: ["2025-06-30", "2025-07-01", "2025-07-02", "2025-07-03", "2025-07-04", "2025-07-07", "2025-07-08", "2025-07-09", "2025-07-10", "2025-07-11"], writableFrom: ends.startDate, ...o,
          });
          return { r: x.r, missed: x.r.warnings.filter((w) => /: only \d+\/\d+ ONE/.test(w)), of: (id: string) => x.r.suggestions.filter((q) => q.staffId === id && q.shiftTypeId === "one").map((q) => q.date.slice(5)).sort() };
        };

        it("from a colleague who has one to spare", () => {
          // t works Tuesdays only and needs one each week; s needs two in the pay period and holds the second Tuesday.
          const x = days([odd("s", least(2, "pay_period")), odd("t", { ...weekdays(2), ...least(1, "week") })], [2, 5], { historicalAssignments: [...spring("s", 3), ...spring("t", 3)] });
          expect(x.of("t")).toEqual(["07-01", "07-08"]);
          expect(x.of("s")).toHaveLength(2); // the giver keeps what they must have
          expect(x.missed).toEqual([]);
        });

        it("also past their FTE share, which a hard minimum comes before", () => {
          // Only June 30 counts for a's June, and one shift in June is more than a's share of that month.
          const x = days([odd("a", least(1, "month")), odd("b", least(1, "pay_period")), odd("c", weekdays(1, 3, 4))], [1, 2, 3, 5], {
            shiftTypes: [OFF, { ...LONG, singleForHours: true }, FILL], historicalAssignments: [...spring("a", 2), ...spring("b", 1), ...spring("c", 0)],
          });
          expect(x.of("a")).toContain("06-30");
          expect(x.missed).toEqual([]);
        });

        it("across a month's end, from someone who then gets a third person's", () => {
          // Only June 30 counts for a's June. b holds it for a minimum of their own, and c has one b can have instead.
          const people = [odd("a", least(1, "month")), odd("b", least(1, "pay_period")), odd("c"), odd("d", { ...weekdays(2, 4, 5), ...least(1, "pay_period") })];
          const x = days(people, [1, 5], { historicalAssignments: [...spring("a", 1), ...spring("b", 2), ...spring("c", 2), cell("c", "2025-07-21"), ...spring("d", 0)] });
          expect(x.of("a")).toContain("06-30");
          expect(x.missed).toEqual([]);
        });

        it("across a month's end when the shift is shared by FTE: the giver, who gets one in July instead, has no extra one (card #1301)", () => {
          // Mondays, Tuesdays and Thursdays. Only June 30 counts for c's June; whoever holds it needs two a week and takes July 2.
          const twice = (id: string, o: Partial<ScheduleStaff> = {}) => odd(id, { ...least(2, "week"), ...o });
          const x = days([odd("a", least(1, "pay_period")), twice("b", weekdays(1, 2, 5)), odd("c", least(1, "month")), twice("d"), odd("e")], [1, 2, 4], {
            shiftTypes: [OFF, { ...LONG, singleForHours: true }, FILL], historicalAssignments: [...spring("a", 3), ...spring("b", 1), ...spring("c", 3), cell("c", "2025-07-21"), ...spring("d", 2), ...spring("e", 0)],
          });
          expect(x.of("c")).toEqual(["06-30"]);
          expect(x.of("d")).toHaveLength(4);
          expect(x.missed).toEqual([]);
        });

        it("first to someone whose minimum ends in this run, before someone who has until later (card #1302)", () => {
          // Thursday July 3: c (Thursdays and Fridays) needs two that week, b (Thursdays only) one by the end of July.
          const people = [odd("a", least(2, "month")), staff("b", { ...el, ...weekdays(4), ...least(1, "month") }), odd("d", least(1, "month")), odd("c", { ...weekdays(4, 5), ...least(2, "week") }), staff("e", { ...el, ...weekdays(2, 3), ...least(1, "pay_period") })];
          const x = days(people, [1, 2, 4, 5], {
            shiftTypes: [OFF, { ...LONG, singleForHours: true }, FILL], historicalAssignments: [...spring("a", 1), ...spring("b", 3), ...spring("d", 1), cell("d", "2025-07-21"), ...spring("c", 2), ...spring("e", 2)],
          });
          expect(x.of("c")).toEqual(expect.arrayContaining(["07-03", "07-04"]));
        });

        it("and a single long shift for exact hours goes by the same order (card #1302)", () => {
          // Tuesday July 1: c needs two that week, a two by the end of July; both work Tuesdays and Wednesdays.
          const x = days([staff("a", { ...el, ...weekdays(2, 3), ...least(2, "month") }), odd("b", { ...weekdays(2, 4, 5), ...least(2, "month") }), odd("c", { ...weekdays(2, 3), ...least(2, "week") })], [1, 2, 3, 5], {
            historicalAssignments: [...spring("a", 3), ...spring("b", 0), ...spring("c", 0)],
          });
          expect(x.of("c")).toEqual(expect.arrayContaining(["07-01", "07-02"]));
        });

        it("but never when over target is prohibited and it would take them over", () => {
          // The same trade as the first test; t is at target without the second one, so it would put t over.
          const factorOrder = [{ key: "overHours", sortOrder: 0, enabled: true, hoursPolicy: "prohibited" as const }];
          const go = (o: Partial<AutoScheduleInput> = {}) => days([odd("s", least(2, "pay_period")), odd("t", { ...weekdays(2), ...least(1, "week"), fixedHoursPerPp: 12, ftePercentage: 0.15 })], [2, 5], { historicalAssignments: [...spring("s", 3), ...spring("t", 3)], factorOrder, ...o });
          const x = go();
          expect(x.of("t")).toHaveLength(1);
          expect(x.missed).toHaveLength(1);
          expect(x.r).toEqual(go({ skipMinimumPassForTest: true }).r); // the tries leave nothing behind
        });
      });
    });
  });

  it("counts every shift a person can take when judging whether their hours stay in reach (card #1266)", () => {
    // x takes the fill shift on Tuesdays only and TWO on Mondays, Wednesdays, Thursdays: 40 h are in reach with ONE on a Tuesday.
    // x is owed most, and a and b could each take a Tuesday within their share: only the reach of x's hours can cost x the turn.
    const x = staff("x", {
      ftePercentage: 0.5, eligibleShiftTypeIds: ["one", "two", "fill", "off"],
      shiftEligibilityRules: [...["one", "fill"].flatMap((id) => [0, 1, 3, 4, 5, 6].map((d) => ({ shiftTypeId: id, type: "ineligible", strength: "rule", ...every(d) }))), ...[0, 2, 5, 6].map((d) => ({ shiftTypeId: "two", type: "ineligible", strength: "rule", ...every(d) }))] as ShiftEligibilityRule[],
    });
    const { count } = run({
      staff: [x, ...["a", "b"].map((id) => staff(id, { eligibleShiftTypeIds: ["one", "fill", "off"] }))],
      shiftTypes: [OFF, { ...ONE, countsTowardFte: true }, { ...TWO, shareLimit: false, shareWithShiftId: null, countsTowardFte: true }, shift("fill", { isFillShift: true, countsTowardFte: true })],
      payPeriods: [{ ...PPS[1], targetHours: 80 }], dates: [...WEEK, "2025-06-09", "2025-06-10", "2025-06-11", "2025-06-12", "2025-06-13"],
      staffingRequirements: [...need("one", [2]), ...need("two", [1, 3])], historicalAssignments: [cell("a", "2025-05-19"), cell("b", "2025-05-20"), cell("x", "2025-05-21", "off")],
    });
    expect([count("x", "one"), count("x", "two")]).toEqual([1, 4]); // 40 h
  });
});

// Card #1327: what each load is divided by. `b` has half of their FTE allocated to other work, `full` all of it.
describe("distributed by unallocated FTE (card #1327)", () => {
  const SIX = [...WEEK, "2025-06-09"];
  const by = (distributeBy: string | null, o: Partial<TestShift> = {}) => [OFF, { ...ONE, distributeBy, ...o }];
  const pair = () => [staff("a"), staff("b", { allocated: 0.5 })];
  const counts = (x: ReturnType<typeof run>, ...ids: string[]) => ids.map((id) => x.count(id, "one", "two"));

  it("gives twice the shifts to someone with twice the unallocated FTE; by total FTE or per person the same", () => {
    expect(counts(run({ staff: pair(), shiftTypes: by("unallocated"), dates: SIX }), "a", "b")).toEqual([4, 2]);
    expect(counts(run({ staff: pair(), shiftTypes: by("total"), dates: SIX }), "a", "b")).toEqual([3, 3]);
    const half = () => [staff("a"), staff("b", { ftePercentage: 0.5, allocated: 0.5 })];
    expect(counts(run({ staff: half(), shiftTypes: by("total"), dates: SIX }), "a", "b")).toEqual([4, 2]);
    expect(counts(run({ staff: half(), shiftTypes: by("head"), dates: SIX }), "a", "b")).toEqual([3, 3]);
  });

  it("changes nothing by percentages alone, nor by saying what the department already says", () => {
    const o = {
      dates: SIX, desirabilityWeights: [{ shiftTypeId: "one", dayOfWeek: 5, weight: -2 }],
      equityFactors: [{ factorType: "desirability", shiftTypeId: null, shiftCode: null, weight: 1, enabled: true }],
      historicalAssignments: [cell("a", "2025-05-23"), cell("b", "2025-05-20"), cell("c", "2025-05-21", "off")],
    };
    const people = (allocated?: number) => ["a", "b", "c"].map((id) => staff(id, { ftePercentage: id === "c" ? 0.5 : 1, ...(id !== "a" && { allocated }) }));
    const before = run({ staff: people(), ...o }).r;
    expect(run({ staff: people(0.6), ...o }).r).toEqual(before);
    expect(run({ staff: people(1), shiftTypes: by("total"), ...o }).r).toEqual(before);
    expect(run({ staff: people(0.6), shiftTypes: by("unallocated"), ...o }).r).not.toEqual(before);
  });

  it("gives someone with everything allocated none while others can, whatever earlier months say", () => {
    const people = (o: Partial<ScheduleStaff> = {}, a: Partial<ScheduleStaff> = {}) => [staff("full", { allocated: 1, ...o }), staff("a", a)];
    const past = [...["19", "20", "22", "23"].map((d) => cell("a", `2025-05-${d}`)), cell("full", "2025-05-21", "off")]; // a is far ahead
    const go = (staffList: ScheduleStaff[]) => run({ staff: staffList, shiftTypes: by("unallocated"), historicalAssignments: past });
    expect(counts(go(people()), "a", "full")).toEqual([5, 0]);
    // Still the one who covers a day nobody else can, and their own hard minimum still counts.
    const notWednesday = { availabilityRules: [0, 1, 2, 4, 5, 6].map((d) => ({ type: "available" as const, strength: "rule" as const, ...every(d) })) };
    expect(counts(go(people({}, notWednesday)), "a", "full")).toEqual([4, 1]);
    expect(counts(go(people({ shiftMinimumTargets: target({ minCount: 2, maxCount: null }) })), "a", "full")).toEqual([3, 2]);
  });

  it("also when the only other person is over their share already", () => {
    // Friday is left. b is at their maximum, and a holds three of the 2.5 they are owed: ahead of `full`, who is owed none and has none.
    const held = [...WEEK.slice(0, 3).map((d) => cell("a", d)), cell("b", WEEK[3])].map((c) => ({ ...c, isLocked: true }));
    const x = run({ staff: [staff("full", { allocated: 1 }), staff("a"), staff("b", { shiftMinimumTargets: target({ minCount: 0, maxCount: 1 }) })], shiftTypes: by("unallocated"), existingAssignments: held });
    expect(counts(x, "a", "full")).toEqual([1, 0]);
  });

  it("gives everybody an equal part when nobody has unallocated time", () => {
    const x = run({ staff: [staff("a", { allocated: 1 }), staff("b", { allocated: 1 })], shiftTypes: by("unallocated"), dates: SIX });
    expect(counts(x, "a", "b")).toEqual([3, 3]);
    expect(Number.isFinite(x.r.quality.breakdown.fairnessSpread)).toBe(true);
  });

  describe("a linked shift with no monthly share of its own", () => {
    const linked = (distributeBy: string, o: Partial<TestShift> = {}) => [OFF, { ...ONE, distributeBy }, { ...TWO, shareLimit: false, distributeBy: "total", ...o }];
    const onTwo = { dates: SIX, staffingRequirements: need("two", [1, 2, 3, 4, 5]) };

    it("is divided the same way", () => {
      expect(counts(run({ staff: pair(), shiftTypes: linked("unallocated"), ...onTwo }), "a", "b")).toEqual([4, 2]);
      expect(counts(run({ staff: pair(), shiftTypes: linked("total"), ...onTwo }), "a", "b")).toEqual([3, 3]);
    });

    it("puts someone with everything allocated last, also when it keeps counts even across months", () => {
      const past = [...["19", "20", "22"].map((d) => cell("a", `2025-05-${d}`, "two")), cell("full", "2025-05-21", "off")];
      for (const evenAcrossMonths of [false, true]) {
        const x = run({ staff: [staff("full", { allocated: 1 }), staff("a")], shiftTypes: linked("unallocated", { evenAcrossMonths }), historicalAssignments: past, ...onTwo });
        expect(counts(x, "a", "full"), String(evenAcrossMonths)).toEqual([6, 0]);
      }
    });
  });

  it("puts someone with everything allocated last for days a holiday rule keeps together", () => {
    const holders = (o: Partial<TestShift>, id = "one") => run({
      staff: [staff("full", { allocated: 1 }), staff("a")], shiftTypes: [...by("unallocated"), { ...TWO, distributeBy: "unallocated", ...o }], dates: WEEK.slice(0, 3),
      staffingRequirements: [...need(id, [3]), { ...need(id, [1])[0], dayKey: "holiday" }], holidays: [{ date: WEEK[0], holidayTypeId: "t" }],
      holidayRules: [{ id: "h", name: "Long weekend", holidayTypeId: "t", sortOrder: 0, days: [{ offset: 0, shiftTypeId: id }, { offset: 2, shiftTypeId: id }] }],
      historicalAssignments: [cell("a", "2025-05-19", id), cell("a", "2025-05-20", id), cell("full", "2025-05-21", "off")],
    }).r.suggestions.filter((s) => s.step === "holiday-rule").map((s) => s.staffId);
    expect(holders({})).toEqual(["a", "a"]);
    for (const evenAcrossMonths of [false, true]) expect(holders({ shareLimit: false, evenAcrossMonths }, "two")).toEqual(["a", "a"]);
  });
});
