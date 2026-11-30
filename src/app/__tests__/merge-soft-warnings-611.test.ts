import { describe, it, expect } from "vitest";
import { proposedMap, newWarnings } from "../merge-soft-warnings";

// Card #611 slice 4: the review screen runs the grid's own cell checks on the whole proposed
// schedule and shows only what the picks would ADD, on the changed day and the days beside it.

const live = new Map([
  ["a:2026-01-05", { shiftTypeId: "call", code: "CALL" }],
  ["a:2026-01-06", { shiftTypeId: "or", code: "OR" }],
]);
const codeOf = (id: string) => id.toUpperCase();

describe("proposedMap", () => {
  it("applies placed shifts and removals over the live cells, leaving live untouched", () => {
    const m = proposedMap(live, [{ staffId: "a", date: "2026-01-06", shiftTypeId: null }, { staffId: "b", date: "2026-01-05", shiftTypeId: "or" }], codeOf);
    expect(m.has("a:2026-01-06")).toBe(false);
    expect(m.get("b:2026-01-05")).toEqual({ shiftTypeId: "or", code: "OR" });
    expect(live.has("a:2026-01-06")).toBe(true);
  });
});

describe("newWarnings", () => {
  // A toy rule: OR the day after CALL breaks a follow rule.
  const check = (staffId: string, date: string, map: ReadonlyMap<string, { shiftTypeId: string }>) => {
    const cell = map.get(`${staffId}:${date}`);
    const prev = map.get(`${staffId}:${new Date(Date.parse(`${date}T12:00:00Z`) - 86_400_000).toISOString().slice(0, 10)}`);
    return cell?.shiftTypeId === "or" && prev?.shiftTypeId === "call" ? [`OR after CALL on ${date}`] : [];
  };
  it("a warning already there live is not shown again", () => {
    const w = newWarnings(live, [{ staffId: "a", date: "2026-01-07", shiftTypeId: "or" }], check, codeOf);
    expect(w.get("a|2026-01-07") ?? []).toEqual([]);
  });
  it("a warning the change causes on the NEXT day is shown on the changed row", () => {
    const base = new Map([["a:2026-01-06", { shiftTypeId: "or", code: "OR" }]]);
    const w = newWarnings(base, [{ staffId: "a", date: "2026-01-05", shiftTypeId: "call" }], check, codeOf);
    expect(w.get("a|2026-01-05")).toEqual(["OR after CALL on 2026-01-06"]);
  });
  it("two changes that only clash together are caught", () => {
    const w = newWarnings(new Map(), [{ staffId: "a", date: "2026-01-05", shiftTypeId: "call" }, { staffId: "a", date: "2026-01-06", shiftTypeId: "or" }], check, codeOf);
    expect([...w.values()].flat()).toContain("OR after CALL on 2026-01-06");
  });
  it("a removal that clears a live warning adds nothing", () => {
    const w = newWarnings(live, [{ staffId: "a", date: "2026-01-06", shiftTypeId: null }], check, codeOf);
    expect([...w.values()].flat()).toEqual([]);
  });
});
