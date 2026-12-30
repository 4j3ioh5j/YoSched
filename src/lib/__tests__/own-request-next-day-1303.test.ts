import { describe, it, expect } from "vitest";
import { autoSchedule, type AutoScheduleInput, type ScheduleStaff } from "../auto-scheduler";
import { buildFollowRuleMap } from "../follow-rules";
import { whenToColumns, legacyPatternToWhen } from "../recurrence";
import type { ScheduleRequestData } from "../schedule-requests";
import { giveUpChoices, ownRequestFieldError, ownRequestMode, ownRequestPair, type OwnRequestRules } from "../own-request-next-day";
import { withDayCaps, type TestShift } from "./test-day-caps";

// Card #1303: someone who asked for a shift that owes a day off AND for a working shift the day after may give
// up their own day off, where that shift's setting says so.

const shift = (id: string, o: Partial<TestShift> & { ownRequestsOverNext?: string } = {}): TestShift => ({
  id, code: id, name: id, defaultHours: 8, defaultHoursWeekend: 0, defaultHoursHoliday: 0,
  countsTowardFte: true, countsAsHolidayWork: true, isLeave: false, isOffShift: false, isFillShift: false,
  sortOrder: 0, schedulePriority: null, weekendPaired: false, holidayWeekendPaired: false,
  ignoresWorkingDays: false, category: "clinical", autoSchedulable: true, ...o,
});
const X = shift("X", { isOffShift: true, countsTowardFte: false, autoSchedulable: false });
const OR = shift("OR", { schedulePriority: 30, isFillShift: true });
const orc = (mode: string) => shift("ORC", { defaultHours: 16, schedulePriority: 20, ownRequestsOverNext: mode });
const OFF_ONLY = [{ sourceShiftId: "ORC", allowedShiftId: null, allowOffShifts: true, mode: "allow" as const }];

let n = 0;
const ask = (staffId: string, date: string, shiftId: string, status: "approved" | "pending" = "pending"): ScheduleRequestData => ({
  id: `r${++n}`, staffId, kind: "REQUEST_SHIFT", strength: "hard", shiftTypeIds: [shiftId], startDate: date, endDate: date, status,
} as ScheduleRequestData);

describe("which pairs of days qualify", () => {
  const rules = (o: { mode?: string; paired?: boolean; follow?: boolean; follower?: { shiftId: string; scope: string } } = {}): OwnRequestRules => {
    const all = new Map([X, OR, { ...orc(o.mode ?? "auto"), weekendPaired: o.paired ?? false }].map((s) => [s.id, s]));
    return { shiftOf: (id) => all.get(id), followMap: buildFollowRuleMap(o.follow === false ? [] : OFF_ONLY), followerOf: (id) => (id === "ORC" ? o.follower : undefined) };
  };
  const both = [ask("a", "2025-05-13", "ORC"), ask("a", "2025-05-14", "OR", "approved")];
  const pair = (r: OwnRequestRules, reqs = both, pending: "off" | "soft" | "full" = "full", who = "a") => ownRequestPair(r, reqs, pending, who, "2025-05-13", "ORC", "2025-05-14", "OR");

  it("the setting only applies where a day off is what follows", () => {
    const eachDay = { shiftId: "X", scope: "each_day" };
    expect(ownRequestMode(rules(), "ORC")).toBe("auto");
    expect(ownRequestMode(rules({ follower: eachDay }), "ORC")).toBe("auto");
    expect(ownRequestMode(rules({ follow: false, follower: eachDay }), "ORC")).toBe("auto");
    expect(ownRequestMode(rules({ mode: "approve" }), "ORC")).toBe("approve");
    for (const o of [{ mode: "no" }, { mode: "sometimes" }, { paired: true }, { follow: false }, { follower: { shiftId: "OR", scope: "each_day" } }, { follower: { shiftId: "X", scope: "each_run" } }]) {
      expect(ownRequestMode(rules(o), "ORC"), JSON.stringify(o)).toBe("no");
    }
  });

  it("both days must be asked for, by that person, for those shifts", () => {
    expect(pair(rules())).toEqual({ mode: "auto", nextApproved: true });
    expect(pair(rules({ mode: "approve" }), [both[0], ask("a", "2025-05-14", "OR")])).toEqual({ mode: "approve", nextApproved: false });
    expect(pair(rules({ mode: "no" }))).toBeNull();
    expect(pair(rules(), [both[0]])).toBeNull();
    expect(pair(rules(), [both[1]])).toBeNull();
    expect(pair(rules(), both, "full", "b")).toBeNull();
    expect(pair(rules(), both, "soft")).toBeNull(); // the ORC is only pending
    expect(pair(rules(), [both[0], { ...both[1], strength: "soft" } as ScheduleRequestData])).toBeNull();
  });

  it("unknown values are refused on save", () => {
    expect(ownRequestFieldError({ ownRequestsOverNext: "auto" })).toBeNull();
    expect(ownRequestFieldError({})).toBeNull();
    expect(ownRequestFieldError({ ownRequestsOverNext: "sometimes" })).toMatch(/must be/);
  });

  it("days to give up: closest to the target, then fewest, then latest; none when nothing keeps them as close", () => {
    const d = (date: string, hours = 8) => ({ date, hours });
    expect(giveUpChoices([d("1"), d("2")], { before: 72, after: 80, target: 80 })).toEqual([[]]);
    expect(giveUpChoices([d("1"), d("2")], { before: 80, after: 88, target: 80 })).toEqual([["2"], ["1"]]);
    expect(giveUpChoices([d("1"), d("2")], { before: 80, after: 96, target: 80 })).toEqual([["2", "1"]]);
    expect(giveUpChoices([d("1", 16)], { before: 80, after: 88, target: 80 })).toEqual([]);
    expect(giveUpChoices([], { before: 80, after: 88, target: 80 })).toEqual([]);
  });
});

const W1 = ["2025-05-12", "2025-05-13", "2025-05-14", "2025-05-15", "2025-05-16"];
const W2 = ["2025-05-19", "2025-05-20", "2025-05-21", "2025-05-22", "2025-05-23"];
const [TUE, WED] = [W1[1], W1[2]];
const person = (id: string, o: Partial<ScheduleStaff> = {}): ScheduleStaff => ({
  id, initials: id.toUpperCase(), ftePercentage: 1, fixedHoursPerPp: null, inFairness: true, eligibleShiftTypeIds: ["OR", "X", "ORC"],
  availabilityRules: [1, 2, 3, 4, 5].map((day) => ({ type: "available" as const, strength: "rule" as const, ...whenToColumns(legacyPatternToWhen({ dayOfWeek: day, pattern: "every" })) })),
  isActive: true, isAutoScheduled: true, specialQualifications: [], ...o,
});
type Opts = Partial<AutoScheduleInput> & { mode?: string; orMin?: number; orMax?: number | null };
function build({ mode = "auto", orMin = 1, orMax = null, ...o }: Opts = {}): AutoScheduleInput {
  return withDayCaps({
    dates: [...W1, ...W2], staff: [person("a"), person("b"), person("c")], shiftTypes: [OR, X, orc(mode)],
    existingAssignments: [], payPeriods: [{ startDate: "2025-05-11", endDate: "2025-05-24", targetHours: 80 }],
    holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [], dayPreferences: [], historicalAssignments: [],
    staffingRequirements: ["1", "2", "3", "4", "5"].flatMap((dayKey) => [
      { shiftTypeId: "OR", shiftCode: "OR", dayKey, minCount: orMin, preferredCount: orMin, maxCount: orMax },
      { shiftTypeId: "ORC", shiftCode: "ORC", dayKey, minCount: 0, preferredCount: 0, maxCount: 1 },
    ]),
    requiredFollowers: [{ sourceShiftId: "ORC", followerShiftId: "X", scope: "each_day", countsTowardTargets: true }],
    schedulingPreferences: { prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2, fourDayWeekendWeight: 3, pendingRequestMode: "full" },
    equityFactors: [], followRules: OFF_ONLY,
    scheduleRequests: [ask("a", TUE, "ORC"), ask("a", WED, "OR")],
    ...o,
  } as AutoScheduleInput);
}
function run(input: AutoScheduleInput) {
  const r = autoSchedule(input);
  const cells = new Map([...input.existingAssignments.map((e) => [`${e.staffId}:${e.date}`, e.code] as const), ...r.suggestions.map((s) => [`${s.staffId}:${s.date}`, s.code] as const)]);
  const of = (id: string) => [...W1, ...W2].map((d) => cells.get(`${id}:${d}`) ?? "-").join(" ");
  return { r, of, at: (d: string, id = "a") => cells.get(`${id}:${d}`), about: r.warnings.filter((w) => w.startsWith("A:") && w.includes(WED)) };
}
const count = (row: string, code: string) => row.split(" ").filter((c) => c === code).length;
const withRequests = (tue: "approved" | "pending" | null, wed: "approved" | "pending") => ({
  scheduleRequests: [...(tue ? [ask("a", TUE, "ORC", tue)] : []), ask("a", WED, "OR", wed)],
});

describe("the scheduler", () => {
  it("automatic: both requested days are given, the person's own other day goes, nobody else changes", () => {
    const no = run(build({ mode: "no" })), yes = run(build());
    expect([no.at(TUE), no.at(WED)]).toEqual(["ORC", "X"]);
    expect([yes.at(TUE), yes.at(WED)]).toEqual(["ORC", "OR"]);
    expect(count(yes.of("a"), "OR")).toBe(count(no.of("a"), "OR")); // one came, one went
    expect(yes.about).toEqual([expect.stringMatching(/^A: OR on 2025-05-\d\d given up to make room for their requested OR on 2025-05-14$/)]);
    for (const id of ["b", "c"]) expect(yes.of(id)).toBe(no.of(id));
  });

  it("only when I approve: a pending day waits with a note, an approved one is given", () => {
    const waits = run(build({ mode: "approve" }));
    expect(waits.at(WED)).toBe("X");
    expect(waits.about.join()).toContain("waits for approval");
    expect(run(build({ mode: "approve", ...withRequests("pending", "approved") })).at(WED)).toBe("OR");
  });

  it("a shift nobody asked for keeps its day off", () => {
    const held = { existingAssignments: [{ staffId: "a", date: TUE, shiftTypeId: "ORC", code: "ORC", isLocked: true }] } as Partial<AutoScheduleInput>;
    expect(run(build({ ...held, ...withRequests(null, "approved") })).at(WED)).not.toBe("OR");
    expect(run(build({ ...held, ...withRequests("pending", "approved") })).at(WED)).toBe("OR");
  });

  it("an approved next day waits for its pending first day, also when approved requests go first", () => {
    const limited = [OR, X, { ...orc("auto"), shareLimit: true, shareRequestsOver: false }, ];
    const r = run(build({ shiftTypes: limited, ...withRequests("pending", "approved") }));
    expect([r.at(TUE), r.at(WED)]).toEqual(["ORC", "OR"]);
  });

  it("a day that can no longer be changed keeps its warning", () => {
    const o = { writableFrom: W1[3], existingAssignments: [{ staffId: "a", date: TUE, shiftTypeId: "ORC", code: "ORC", isLocked: true }] } as Partial<AutoScheduleInput>;
    const r = run(build(o));
    expect(r.at(WED)).toBeUndefined();
    expect(r.about).toEqual(run(build({ ...o, mode: "no" })).about);
    expect(r.about.join()).toContain("could not honor pending shift request");
  });

  it("over the hours with no day to give up: everything is put back and the reason is said", () => {
    for (const o of [{ orMin: 3 }, { scheduleRequests: [ask("a", TUE, "ORC"), ...[...W1, ...W2].filter((d) => d !== TUE).map((d) => ask("a", d, "OR"))] }]) {
      const no = run(build({ mode: "no", ...o })), yes = run(build(o));
      expect(yes.at(WED)).toBe("X");
      expect(yes.about.join()).toMatch(/stays pending — it would take them over their hours/);
      for (const id of ["a", "b", "c"]) expect(yes.of(id)).toBe(no.of(id));
    }
  });

  it("refused when the day is full, at a hard maximum, or when someone else's rule would break", () => {
    const full = run(build({ orMax: 2 }));
    expect(full.at(WED)).toBe("X");
    expect(full.about.join()).toContain("already has its 2 OR");
    const atMax = person("a", { shiftMinimumTargets: [{ shiftTypeId: "OR", minCount: 0, maxCount: 7, window: "pay_period", strength: "rule" }] });
    const max = run(build({ staff: [atMax, person("b"), person("c")] }));
    expect(max.at(WED)).toBe("X");
    expect(max.about.join()).toContain("at their maximum");
    const b = person("b", { availabilityRules: [...person("b").availabilityRules, { type: "unavailable", strength: "rule", ...whenToColumns(legacyPatternToWhen({ dayOfWeek: 3, pattern: "every" })), conditionStaffId: "a", conditionType: "working" } as unknown as ScheduleStaff["availabilityRules"][number]] });
    const no = run(build({ mode: "no", staff: [person("a"), b, person("c")] })), rule = run(build({ staff: [person("a"), b, person("c")] }));
    expect(no.at(WED, "b")).toBe("OR");
    expect(rule.at(WED)).toBe("X");
    expect(rule.about.join()).toContain("who works with whom");
    expect(rule.of("b")).toBe(no.of("b"));
  });

  it("a rerun beside a saved next day keeps the first day and owes no day off", () => {
    const saved = { existingAssignments: [{ staffId: "a", date: WED, shiftTypeId: "OR", code: "OR", isLocked: true }] } as Partial<AutoScheduleInput>;
    for (const mode of ["auto", "approve"]) expect(run(build({ mode, ...saved })).at(TUE), mode).toBe("ORC");
    expect(run(build({ mode: "no", ...saved })).at(TUE)).not.toBe("ORC");
  });
});
