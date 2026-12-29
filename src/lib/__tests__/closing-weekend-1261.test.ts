import { describe, expect, it } from "vitest";
import { buildFollowRuleMap } from "../follow-rules";
import type { ScheduleRequestData } from "../schedule-requests";
import { closingPairBlock, secondDayBlock, secondDayHolders, type ClosingCell, type ClosingShift, type ClosingStaff, type ClosingWorld } from "../closing-weekend";

// Card #1261 slice 4: who can take the second day of a run's closing weekend. The run ends on Saturday
// 2027-04-03; Sunday 04-04 opens the next pay period (04-04 to 04-17, 80 hours).
const SAT = "2027-04-03", SUN = "2027-04-04", MON = "2027-04-05";
const shift = (id: string, extra: Partial<ClosingShift> = {}): ClosingShift =>
  ({ id, code: id.toUpperCase(), isLeave: false, isOffShift: false, ignoresWorkingDays: false, ...extra });
const WKND = shift("wknd"), DAY = shift("day"), ADM = shift("adm"), OFF = shift("off", { isOffShift: true });
const person = (id: string, extra: Partial<ClosingStaff> = {}): ClosingStaff => ({
  id, eligibleShiftTypeIds: ["wknd", "day", "adm"],
  availabilityRules: [{ type: "available", strength: "rule", whenKind: "every", whenDays: [] }], ...extra,
});
const HOURS: Record<string, number> = { wknd: 12, day: 8, adm: 8, off: 0 };

function world(cells: Record<string, ClosingCell>, extra: Partial<ClosingWorld> = {}): ClosingWorld {
  const all: Record<string, ClosingCell> = { [`a:${SAT}`]: { shiftTypeId: "wknd", isLocked: false, source: "auto" }, ...cells };
  return {
    second: SUN,
    shifts: new Map([WKND, DAY, ADM, OFF].map((s) => [s.id, s])),
    payPeriods: [{ startDate: "2027-03-21", endDate: SAT, targetHours: 80 }, { startDate: SUN, endDate: "2027-04-17", targetHours: 80 }],
    targetPeriods: [{ startDate: "2027-03-21", endDate: SAT }, { startDate: SUN, endDate: "2027-04-17" }],
    followRules: buildFollowRuleMap([]),
    followerOf: (id) => (id === "wknd" ? { followerShiftId: "adm", counts: true } : undefined),
    isHoliday: () => false,
    requests: [], pendingMode: "soft", requestsBeatWeekdays: false,
    capOf: () => null,
    cellAt: (id, d) => all[`${id}:${d}`],
    staffIds: ["a", "b"],
    datesOf: (id, st) => Object.keys(all).filter((k) => k.startsWith(`${id}:`) && all[k].shiftTypeId === st).map((k) => k.slice(id.length + 1)),
    hours: (_id, st) => HOURS[st] ?? 0,
    targetHours: (_p, pp) => pp.targetHours,
    ...extra,
  };
}
const cell = (shiftTypeId: string, source = "manual", isLocked = false): ClosingCell => ({ shiftTypeId, source, isLocked });
const request = (extra: Partial<ScheduleRequestData>): ScheduleRequestData => ({
  id: "r", staffId: "a", startDate: SUN, endDate: SUN, kind: "OFF", shiftTypeIds: [], leaveShiftTypeId: null,
  strength: "hard", status: "approved", autoApproved: false, receivedAt: null, offStrategyOrder: [], ...extra,
} as ScheduleRequestData);
const block = (w: ClosingWorld, p = person("a")) => secondDayBlock(w, p, WKND);

describe("the closing weekend's second day", () => {
  it("is open to someone with nothing in the way, or with only a day off the scheduler placed", () => {
    expect(block(world({}))).toBeNull();
    expect(block(world({ [`a:${SUN}`]: cell("off", "auto") }))).toBeNull();
  });

  it("never replaces a hand-entered, imported, requested or locked cell", () => {
    for (const c of [cell("off"), cell("off", "imported"), cell("off", "request"), cell("off", "auto", true), cell("day", "auto")]) {
      expect(block(world({ [`a:${SUN}`]: c }))).toBe("already has something that day");
    }
  });

  it("accepts the person who has the shift there already, and names who holds it", () => {
    const w = world({ [`b:${SUN}`]: cell("wknd") }, { capOf: () => 1 });
    expect(secondDayHolders(w, "wknd")).toEqual(["b"]);
    expect(block(w, person("b"))).toBeNull();
    expect(block(w)).toBe("Max for WKND that day already reached");
    expect(secondDayHolders(world({}, { requests: [request({ kind: "REQUEST_SHIFT", shiftTypeIds: ["wknd"] })] }), "wknd")).toEqual(["a"]);
  });

  it("respects requests for the second day", () => {
    expect(block(world({}, { requests: [request({})] }))).toBe("asked not to work that day");
    expect(block(world({}, { requests: [request({ kind: "REQUEST_SHIFT", shiftTypeIds: ["day"] })] }))).toBe("asked for another shift that day");
  });

  it("passes over someone whose next pay period has no room, the day owed after the weekend included", () => {
    const week = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`a:2027-04-${String(6 + i).padStart(2, "0")}`, cell("day")]));
    expect(block(world(week(7)))).toBeNull(); // 56 + 12 + 8 = 76
    expect(block(world(week(8)))).toBe("their next pay period is already full"); // 64 + 12 + 8 = 84
  });

  it("can't be judged without the next pay period", () => {
    expect(block(world({}, { payPeriods: [{ startDate: "2027-03-21", endDate: SAT, targetHours: 80 }] }))).toBe("the next pay period isn't set up yet");
  });

  it("needs the Monday to take the day owed after it", () => {
    expect(block(world({ [`a:${MON}`]: cell("adm") }))).toBeNull();
    expect(block(world({ [`a:${MON}`]: cell("day") }))).toBe(`no room for ADM on ${MON}`);
    expect(block(world({}), person("a", { eligibleShiftTypeIds: ["wknd"] }))).toBe("not eligible for ADM");
    expect(block(world({}, { isHoliday: (d) => d === MON }), person("a", { eligibleShiftTypeIds: ["wknd"] }))).toBeNull();
  });

  it("respects a follow rule against the Monday already saved", () => {
    const followRules = buildFollowRuleMap([{ sourceShiftId: "wknd", allowedShiftId: "day", allowOffShifts: false, mode: "block" }]);
    expect(block(world({ [`a:${MON}`]: cell("day") }, { followRules, followerOf: () => undefined }))).toBe(`DAY on ${MON} can't follow WKND`);
  });

  it("respects a hard maximum and a hard minimum gap across the end of the run", () => {
    const max = person("a", { shiftMinimumTargets: [{ shiftTypeId: "wknd", minCount: 0, maxCount: 2, window: "days", windowDays: 28, strength: "rule" }] });
    expect(block(world({}), max)).toBeNull();
    const later = { "a:2027-04-17": cell("wknd") };
    expect(block(world(later), max)).toBe("at their most WKND");
    const w = world(later);
    expect(secondDayBlock(w, person("a"), { ...WKND, minGapDays: 14, minGapStrength: "rule" })).toBe("too close to another WKND");
    expect(secondDayBlock(w, person("a"), { ...WKND, minGapDays: 14, minGapStrength: "preference" })).toBeNull();
  });

  it("holds the first day to the same hard rules, for the save", () => {
    const pair = (w: ClosingWorld, p = person("a"), st = WKND) => closingPairBlock(w, p, st);
    const once = person("a", { shiftMinimumTargets: [{ shiftTypeId: "wknd", minCount: 0, maxCount: 1, window: "pay_period", strength: "rule" }] });
    expect(pair(world({}), once)).toBeNull(); // the two days are in different pay periods
    expect(pair(world({ "a:2027-03-31": cell("wknd") }), once)).toBe("at their most WKND");
    const gap = { ...WKND, minGapDays: 5, minGapStrength: "rule" };
    expect(pair(world({ "a:2027-03-29": cell("wknd") }), person("a"), gap)).toBeNull();
    expect(pair(world({ "a:2027-03-31": cell("wknd") }), person("a"), gap)).toBe("too close to another WKND");
    const followRules = buildFollowRuleMap([{ sourceShiftId: "day", allowedShiftId: "wknd", allowOffShifts: true, mode: "block" }]);
    expect(pair(world({ "a:2027-04-02": cell("day") }, { followRules }))).toBe("WKND can't follow DAY");
  });

  it("respects availability that depends on another person", () => {
    const p = person("a", { availabilityRules: [{ type: "available", strength: "rule", whenKind: "every", whenDays: [], conditionStaffId: "b", conditionType: "working" }] });
    const noFollower = { followerOf: () => undefined };
    expect(block(world({}, noFollower), p)).toBe("not available that day");
    expect(block(world({ [`b:${SUN}`]: cell("day") }, noFollower), p)).toBeNull();
  });
});
