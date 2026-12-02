import { describe, it, expect } from "vitest";
import { filePreferences, type FilePrefCell } from "../file-preferences";

// Card #648 slice 6: with "Prefer the file's value", each staged file difference is a soft
// preference for the auto-scheduler, in its own engine input (never a request). Person-days where
// the files disagree, and cells where one file disagrees with itself, are dropped.

const shiftTypes = [{ id: "D" }, { id: "N" }];
const cell = (o: Partial<FilePrefCell> & { id: string }): FilePrefCell => ({
  staffId: "s1", date: "2026-12-10", proposal: { kind: "shift", id: "D" }, proposalKey: "shift:D", ...o,
});

describe("file preferences (card #648 slice 6)", () => {
  it("a file shift is a preference for that shift on that day", () => {
    const { prefs, skipped } = filePreferences([cell({ id: "c1" })], shiftTypes);
    expect(skipped).toEqual({ disagree: 0, options: 0, unknownShift: 0 });
    expect(prefs).toEqual([{ staffId: "s1", date: "2026-12-10", shiftTypeId: "D" }]);
  });

  it("a file that says no shift is a preference for no shift", () => {
    const { prefs } = filePreferences([cell({ id: "c1", proposal: { kind: "none" }, proposalKey: "none" })], shiftTypes);
    expect(prefs).toEqual([{ staffId: "s1", date: "2026-12-10", shiftTypeId: null }]);
  });

  it("two files that disagree on a person-day: neither is used", () => {
    const { prefs, skipped } = filePreferences([
      cell({ id: "c1" }),
      cell({ id: "c2", proposal: { kind: "shift", id: "N" }, proposalKey: "shift:N" }),
      cell({ id: "c3", date: "2026-12-11" }),
    ], shiftTypes);
    expect(prefs).toEqual([{ staffId: "s1", date: "2026-12-11", shiftTypeId: "D" }]);
    expect(skipped.disagree).toBe(2);
  });

  it("two files that agree on a person-day: one preference", () => {
    const { prefs } = filePreferences([cell({ id: "c1" }), cell({ id: "c2" })], shiftTypes);
    expect(prefs).toHaveLength(1);
  });

  it("a file that disagrees with itself (options) is not used", () => {
    const { prefs, skipped } = filePreferences([
      cell({ id: "c1", proposal: { kind: "options", values: ["D", null] }, proposalKey: "options:-,D" }),
    ], shiftTypes);
    expect(prefs).toEqual([]);
    expect(skipped.options).toBe(1);
  });

  it("a shift that no longer exists is not used", () => {
    const { prefs, skipped } = filePreferences([cell({ id: "c1", proposal: { kind: "shift", id: "GONE" }, proposalKey: "shift:GONE" })], shiftTypes);
    expect(prefs).toEqual([]);
    expect(skipped.unknownShift).toBe(1);
  });

  it("a malformed stored proposal is not used", () => {
    const { prefs } = filePreferences([cell({ id: "c1", proposal: { kind: "shift" } as never, proposalKey: "shift:" })], shiftTypes);
    expect(prefs).toEqual([]);
  });

  it("the order is stable (date, staff), whatever order the rows came in", () => {
    const { prefs } = filePreferences([
      cell({ id: "b", staffId: "s2" }), cell({ id: "a", staffId: "s1", date: "2026-12-11" }), cell({ id: "c", staffId: "s1" }),
    ], shiftTypes);
    expect(prefs.map((p) => `${p.staffId}:${p.date}`)).toEqual(["s1:2026-12-10", "s2:2026-12-10", "s1:2026-12-11"]);
  });
});
