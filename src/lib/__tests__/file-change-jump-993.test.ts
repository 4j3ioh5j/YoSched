import { describe, it, expect } from "vitest";
import { jumpStep, planJump } from "../file-change-jump";

// Card #993 P3a: after Show on schedule the grid goes to the first change. On the shown days it
// jumps at once; else it opens that month and jumps once that month is shown. Any other month
// shown first (the user moved), or Live, drops the jump: a late load never moves the user.

const shown = ["2026-11-30", "2026-12-01", "2026-12-31", "2027-01-03"];

describe("planJump", () => {
  it("a change on the shown days (padding included) jumps here", () => {
    expect(planJump({ date: "2026-12-01", staffId: "s1" }, shown)).toEqual({ kind: "here" });
    expect(planJump({ date: "2027-01-03", staffId: "s1" }, shown)).toEqual({ kind: "here" });
  });
  it("a change on other days opens its month (month index from 0) and waits for it", () => {
    expect(planJump({ date: "2027-02-14", staffId: "s1" }, shown)).toEqual({ kind: "month", year: 2027, month: 1, key: "2027-02" });
    expect(planJump({ date: "2025-12-09", staffId: "s1" }, shown)).toEqual({ kind: "month", year: 2025, month: 11, key: "2025-12" });
  });
});

describe("jumpStep", () => {
  const p = { date: "2027-02-14", staffId: "s1", key: "2027-02" };
  it("jumps once that month is shown", () => {
    expect(jumpStep(p, "2027-02", false)).toBe("jump");
  });
  it("another month shown (the user moved) drops it; so does Live", () => {
    expect(jumpStep(p, "2027-03", false)).toBe("drop");
    expect(jumpStep(p, "2027-02", true)).toBe("drop");
  });
  it("nothing waiting: nothing to do", () => {
    expect(jumpStep(null, "2027-02", false)).toBe("none");
  });
});
