import { describe, it, expect } from "vitest";
import { findHeaders, matchScheduleFile, defaultMatchSettings, type MatchContext } from "../merge-file-match";
import type { RawSheet } from "../merge-file-read";

// Card #611 slice 4: a sheet's header row is found even when the sheet cannot be matched, so a
// sheet with two date columns can be shown and the person merging can choose. A date column is
// never taken from a saved layout: a saved position goes wrong once the file's columns move.

const STAFF = [{ id: "a", initials: "AA", name: "Alice Able", aliases: [] as string[] }];
const SHIFTS = [{ id: "or", code: "OR", dedicatedColumn: false }];
const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
  staff: STAFF,
  shiftTypes: SHIFTS,
  aggColumns: [],
  countColumns: [],
  settings: defaultMatchSettings("MM-DD"),
  layout: null,
  range: { start: "2026-01-01", end: "2026-01-31" },
  ...over,
});

// Column 0 is a note's date ("DATE" too); column 2 holds the schedule's dates.
const twoDates = (): RawSheet => ({
  name: "JAN 2026",
  rows: [
    ["MD schedule"],
    ["DATE", "DAY", "DATE", "AA"],
    ["12-01", "MON", "01-05", "OR"],
    ["12-02", "TUE", "01-06", ""],
  ],
});

describe("findHeaders", () => {
  it("finds the header row and every date column, even when the sheet has two", () => {
    const [h] = findHeaders([twoDates()], defaultMatchSettings("MM-DD"));
    expect(h).toEqual({ sheet: "JAN 2026", headerRow: 1, headers: ["DATE", "DAY", "DATE", "AA"], dateCols: [0, 2] });
  });
  it("a sheet with no date header has no header row", () => {
    const [h] = findHeaders([{ name: "Notes", rows: [["hello"]] }], defaultMatchSettings("MM-DD"));
    expect(h).toEqual({ sheet: "Notes", headerRow: -1, headers: [], dateCols: [] });
  });
});

describe("choosing the date column", () => {
  it("two date columns and no choice: the sheet is flagged and not read", () => {
    const m = matchScheduleFile([twoDates()], ctx());
    expect(m.flags.map((f) => f.code)).toContain("ambiguous-date-column");
    expect(m.staffCells.size).toBe(0);
  });
  it("a saved layout's date column is NOT used (its columns may have moved since)", () => {
    const m = matchScheduleFile([twoDates()], ctx({ layout: { columns: {}, dateCol: 0 } }));
    expect(m.flags.map((f) => f.code)).toContain("ambiguous-date-column");
    expect(m.staffCells.size).toBe(0);
  });
  it("the column chosen for this upload is used", () => {
    const m = matchScheduleFile([twoDates()], ctx({ dateCols: { "JAN 2026": 2 } }));
    expect(m.flags.map((f) => f.code)).not.toContain("ambiguous-date-column");
    expect(m.sheets[0].dateCol).toBe(2);
    expect(m.staffCells.get("a|2026-01-05")?.text).toBe("OR");
  });
  it("a choice that is not one of the sheet's date columns is refused, never guessed", () => {
    const m = matchScheduleFile([twoDates()], ctx({ dateCols: { "JAN 2026": 3 } }));
    expect(m.flags.map((f) => f.code)).toContain("ambiguous-date-column");
    expect(m.staffCells.size).toBe(0);
  });
});
