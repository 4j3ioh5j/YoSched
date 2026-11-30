import { describe, it, expect } from "vitest";
import { sentCellsYoSched, sentCellsOriginal } from "../merge-sent";
import { input, NOW } from "./fixtures/export-input";
import type { MatchResult } from "../merge-file-match";

// Card #611 slice 6b-2b: what a downloaded merged file holds differently from the upload, per
// person and day, exactly as the file holds it (review #3655): YoSched's layout lists only people
// with a printed column; the original layout only the cells it really wrote.

const RANGE = { start: "2026-01-01", end: "2026-01-05" };
const match = (cells: Record<string, string | null>): Pick<MatchResult, "staffCells"> => ({
  staffCells: new Map(Object.entries(cells).map(([k, v]) => [k, { value: v === null ? { kind: "blank" } : { kind: "code", shiftTypeId: v, text: v }, text: v ?? "", at: [] }])) as MatchResult["staffCells"],
});
const revs = new Map([["a|2026-01-02", "r1"]]);

describe("sentCellsYoSched", () => {
  it("each printed person-day whose value differs from the upload, with the agreed value's revision", () => {
    // The upload says A had OR on Jan 2 (YoSched: ORL) and CALL on Jan 3 (the same).
    const cells = sentCellsYoSched(input(), RANGE, NOW, match({ "a|2026-01-02": "or", "a|2026-01-03": "call" }), revs);
    const a = cells.filter((c) => c.staffId === "a");
    expect(a).toContainEqual({ staffId: "a", date: "2026-01-02", value: "orl", baselineRevision: "r1" });
    expect(a.find((c) => c.date === "2026-01-03")).toBeUndefined(); // the same in both
    expect(a).toContainEqual({ staffId: "a", date: "2026-01-01", value: "hol", baselineRevision: null }); // the upload shows nothing there
    expect(a.find((c) => c.date === "2026-01-04")).toBeUndefined(); // empty on both sides
  });
  it("a person print hides that month gets no rows", () => {
    // B worked only an off shift in January, so B has no printed column then.
    const cells = sentCellsYoSched(input(), RANGE, NOW, match({}), revs);
    expect(cells.some((c) => c.staffId === "b")).toBe(false);
  });
});

describe("sentCellsOriginal", () => {
  it("only the person cells the writer actually wrote; a cleared cell records null", () => {
    const writes = [
      { sheet: "JAN", row: 3, col: 2, staffId: "a", date: "2026-01-02", shiftTypeId: "orl", value: { kind: "text" as const, text: "ORL" }, text: "ORL" },
      { sheet: "JAN", row: 4, col: 2, staffId: "a", date: "2026-01-03", shiftTypeId: null, value: { kind: "empty" as const }, text: "" },
      { sheet: "JAN", row: 3, col: 5, staffId: null, date: "2026-01-02", shiftTypeId: null, value: { kind: "number" as const, n: 2 }, text: "2" },
    ];
    expect(sentCellsOriginal(writes, revs)).toEqual([
      { staffId: "a", date: "2026-01-02", value: "orl", baselineRevision: "r1" },
      { staffId: "a", date: "2026-01-03", value: null, baselineRevision: null },
    ]);
  });
});
