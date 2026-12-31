import { describe, it, expect } from "vitest";
import { allocatedPart, allocationProblem, ofFullFte, ofOwnFte, whyNotCounted, type AllocationShift } from "@/lib/allocation";
import { loadBasis } from "@/lib/shift-share-link";
import { workedShare } from "@/lib/worked-share";

// Card #1327: which allocated percentages count, both directions of the linked boxes, and what a save refuses.

const shift = (id: string, over: Partial<AllocationShift> = {}): AllocationShift => ({ id, code: id.toUpperCase(), category: "work", isLeave: false, isOffShift: false, shareLimit: false, shareWithShiftId: null, distributeBy: null, sortOrder: 0, ...over });
const shifts = [
  shift("icu"), shift("card"), shift("ucla"), shift("al", { category: "leave", isLeave: true }), shift("x", { isOffShift: true }),
  shift("orc", { shareLimit: true, distributeBy: "unallocated" }), shift("orl", { shareWithShiftId: "orc" }), // one load, orl with no monthly share
  shift("call", { shareLimit: true, distributeBy: "total" }),
];

describe("card #1327: one basis per load", () => {
  it("every member of a load gets the basis of the members with a monthly share", () => {
    expect([loadBasis("orc", shifts), loadBasis("orl", shifts), loadBasis("call", shifts)]).toEqual(["unallocated", "unallocated", "total"]);
  });
  it("is the department's setting (null) with no monthly share, no choice, or an unknown one", () => {
    expect(loadBasis("icu", [shift("icu", { distributeBy: "unallocated" })])).toBeNull();
    expect(loadBasis("a", [shift("a", { shareLimit: true })])).toBeNull();
    expect(loadBasis("a", [shift("a", { shareLimit: true, distributeBy: "later" })])).toBeNull();
  });
  it("members left different by a restore still share one basis: the first in the shift order decides", () => {
    const mixed = [shift("a", { shareLimit: true, distributeBy: "total", sortOrder: 2 }), shift("b", { shareLimit: true, distributeBy: "head", sortOrder: 1, shareWithShiftId: "a" })];
    expect([loadBasis("a", mixed), loadBasis("b", mixed)]).toEqual(["head", "head"]);
  });
});

describe("card #1327: allocated FTE", () => {
  it("counts work shifts only, and never a shift whose load is distributed by unallocated FTE", () => {
    expect(["icu", "ucla", "call", "al", "x", "orc", "orl", "gone"].map((id) => whyNotCounted(id, shifts))).toEqual([null, null, null, "not-work", "not-work", "distributed", "distributed", "gone"]);
    const rows = [{ shiftTypeId: "icu", percent: 20 }, { shiftTypeId: "card", percent: 20 }, { shiftTypeId: "orl", percent: 50 }, { shiftTypeId: "al", percent: 5 }];
    expect(allocatedPart(rows, 0.8, shifts)).toBeCloseTo(0.4, 10);
  });
  it("is at most all of their FTE, exactly 1 for three thirds, and nothing for a type with no FTE", () => {
    const third = (id: string) => ({ shiftTypeId: id, percent: 33.3333 });
    expect(allocatedPart([third("icu"), third("card"), third("ucla")], 1, shifts)).toBe(1);
    expect(allocatedPart([{ shiftTypeId: "icu", percent: 80 }, { shiftTypeId: "card", percent: 80 }], 1, shifts)).toBe(1);
    expect(allocatedPart([{ shiftTypeId: "icu", percent: 80 }], null, shifts)).toBe(0);
  });
  it("the two boxes follow each other at any FTE", () => {
    expect(ofFullFte(43, 0.8)).toBe(34.4);
    expect(ofOwnFte(34.4, 0.8)).toBe(43);
    for (const fte of [0.2, 0.6, 0.8, 1, 1.2]) for (const v of [7, 12.5, 19.99]) expect(ofFullFte(ofOwnFte(v, fte)!, fte)).toBe(v);
    expect(ofOwnFte(10, 0)).toBeNull();
  });
});

describe("card #1327: what a save refuses", () => {
  const icu = (percent: number) => [{ shiftTypeId: "icu", percent }];
  const on = (id: string) => [{ shiftTypeId: id, percent: 10 }];
  it("names the reason, in plain words", () => {
    expect(allocationProblem(icu(43), [], true, shifts)).toBeNull();
    expect(allocationProblem(icu(43), [], false, shifts)).toMatchObject({ status: 400, error: expect.stringContaining("no FTE") });
    for (const bad of [0, -1, 100.5]) expect(allocationProblem(icu(bad), [], true, shifts)?.status).toBe(400);
    expect(allocationProblem([...icu(20), ...icu(30)], [], true, shifts)?.error).toBe("A shift can be allocated only once.");
    expect(allocationProblem([...icu(60), { shiftTypeId: "card", percent: 44 }], [], true, shifts)?.error).toBe("These add up to 104% of their FTE. The most is 100%.");
    expect(allocationProblem(on("al"), [], true, shifts)?.status).toBe(400);
    expect(allocationProblem(on("gone"), [], true, shifts)?.status).toBe(409);
    expect(allocationProblem(on("orl"), [], true, shifts)).toEqual({ status: 409, error: "ORL is distributed by unallocated FTE, so it can't be allocated to a person." });
  });
  it("a stored row that stopped counting does not block another edit, but can't be changed", () => {
    expect(allocationProblem([...on("orl"), ...icu(20)], on("orl"), true, shifts)).toBeNull();
    expect(allocationProblem([{ shiftTypeId: "orl", percent: 11 }], on("orl"), true, shifts)?.status).toBe(409);
    expect(allocationProblem(on("orl"), on("orl"), false, shifts)).toBeNull();
  });
});

describe("card #1327: what they actually worked", () => {
  it("counts days with hours on work shifts, by that person's own hours and the kind of day", () => {
    const s = (id: string, wd: number, we: number, hol: number, over = {}) => ({ id, category: "work", isLeave: false, isOffShift: false, defaultHours: wd, defaultHoursWeekend: we, defaultHoursHoliday: hol, ...over });
    const at = (date: string, shiftTypeId: string) => ({ date, shiftTypeId });
    const got = workedShare({
      staffId: "p", weekendStartDow: 6, holidays: new Set(["2026-12-25"]),
      shifts: [s("icu", 8, 8, 8), s("call", 16, 0, 0), s("ucla", 0, 0, 0), s("al", 8, 0, 0, { category: "leave", isLeave: true }), s("x", 0, 0, 0, { isOffShift: true })],
      overrides: [{ staffId: "p", shiftTypeId: "ucla", durationHrs: 4, durationHrsWeekday: 4, durationHrsWeekend: 0, durationHrsHoliday: 0 }],
      // Mon icu, Tue icu, Wed call, Sat call (no hours), Christmas call (no hours), Thu ucla (own hours), leave, day off
      assignments: [at("2026-12-07", "icu"), at("2026-12-08", "icu"), at("2026-12-09", "call"), at("2026-12-12", "call"), at("2026-12-25", "call"), at("2026-12-10", "ucla"), at("2026-12-14", "al"), at("2026-12-15", "x")],
    });
    expect(got).toEqual({ days: 4, byShift: [{ shiftTypeId: "icu", days: 2 }, { shiftTypeId: "call", days: 1 }, { shiftTypeId: "ucla", days: 1 }] });
  });
});
