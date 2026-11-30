import { describe, it, expect } from "vitest";
import { exportYearXlsx } from "../export-xlsx";
import { buildPrintedYear } from "../print-month-model";
import { DEFAULT_PRINT_LAYOUT } from "../print-layout";
import { input, NOW } from "./fixtures/export-input";
import { readScheduleFile, DEFAULT_READ_LIMITS, type RawSheet, type RawCell } from "../merge-file-read";
import { matchScheduleFile, defaultMatchSettings, normalizeHeader, type MatchContext, type MergeFlag } from "../merge-file-match";

// Card #611 slice 1: matching a read file to YoSched's staff, shifts and special columns.
// Pure: no database. The round-trip tests read our own Excel export back.

const STAFF = [
  { id: "a", initials: "AA", name: "Alice Able", aliases: [] as string[] },
  { id: "b", initials: "BB", name: "Bob Baker", aliases: [] as string[] },
  { id: "c", initials: "CC", name: "Cara Cole", aliases: [] as string[] },
];
const SHIFTS = [
  { id: "or", code: "OR", dedicatedColumn: false },
  { id: "orl", code: "ORL", dedicatedColumn: false },
  { id: "call", code: "CALL", dedicatedColumn: false },
  { id: "x", code: "X", dedicatedColumn: false },
  { id: "hol", code: "HOL", dedicatedColumn: false },
  { id: "icu", code: "ICU", dedicatedColumn: true },
];

function ctx(over: Partial<MatchContext> = {}): MatchContext {
  return {
    staff: STAFF,
    shiftTypes: SHIFTS,
    aggColumns: [],
    countColumns: [{ id: "c1", label: "#" }],
    settings: defaultMatchSettings("MM-DD"),
    layout: null,
    range: { start: "2026-01-01", end: "2026-01-31" },
    ...over,
  };
}

async function exportedSheets(over: Parameters<typeof input>[0] = {}): Promise<RawSheet[]> {
  const r = await readScheduleFile("MD.xlsx", await exportYearXlsx(buildPrintedYear(input(over), 2026, NOW)), DEFAULT_READ_LIMITS);
  if (!r.ok) throw new Error(r.error);
  return r.sheets;
}

const codes = (flags: MergeFlag[]) => flags.map((f) => f.code);
const clone = (s: RawSheet[]): RawSheet[] => s.map((x) => ({ name: x.name, rows: x.rows.map((r) => [...r]) }));
const FEB_WORK = { staffId: "a", date: "2026-02-03", shiftTypeId: "or", code: "OR" };
const withFeb = () => exportedSheets({ assignments: [...input().assignments, FEB_WORK] });
const janOnly = (s: RawSheet[]) => s.filter((x) => x.name === "JAN 2026");

describe("matchScheduleFile: our own export", () => {
  it("maps every column and reads every cell in the range", async () => {
    const m = matchScheduleFile(janOnly(await exportedSheets()), ctx());
    expect(m.sheets).toHaveLength(1);
    const s = m.sheets[0];
    expect([s.year, s.month, s.headerRow, s.dateCol, s.dayCol]).toEqual([2026, 0, 1, 0, 1]);
    expect(s.columns.map((c) => [c.header, c.target])).toEqual([
      ["AA", { kind: "staff", staffId: "a" }],
      ["CC", { kind: "staff", staffId: "c" }],
      ["ICU", { kind: "ded", shiftTypeId: "icu" }],
      ["#", { kind: "count", countId: "c1" }],
      ["", { kind: "ignore" }], // the pay-period strip
    ]);
    expect(m.staffCells.get("a|2026-01-02")?.value).toEqual({ kind: "code", shiftTypeId: "orl", text: "ORL" });
    expect(m.staffCells.get("c|2026-01-05")?.value).toEqual({ kind: "code", shiftTypeId: "icu", text: "ICU" });
    expect(m.staffCells.get("a|2026-01-10")?.value).toEqual({ kind: "blank" });
    expect(m.staffCells.get("a|2026-01-02")?.at).toEqual([{ sheet: "JAN 2026", row: 3, col: 2 }]);
    expect(m.dedCells.get("icu|2026-01-05")).toMatchObject({ staffIds: ["c"], unknown: [], text: "CC" });
    expect(m.countCells.get("c1|2026-01-02")).toMatchObject({ value: 2 });
    // Outside the range: Feb 1 is on the sheet but not asked for.
    expect(m.staffCells.has("a|2026-02-01")).toBe(false);
    expect(m.datesSeen).toHaveLength(31);
    // BB did not work January, so the export has no column for BB.
    expect(m.staffWithoutColumn).toEqual([{ sheet: "JAN 2026", staffIds: ["b"] }]);
    expect(codes(m.flags)).toEqual(["staff-no-column"]);
  });

  it("columns in another order match the same way", async () => {
    const sheets = janOnly(await exportedSheets());
    const swap = (row: RawCell[]) => { const r = [...row]; [r[2], r[3]] = [r[3], r[2]]; [r[4], r[5]] = [r[5], r[4]]; return r; };
    const moved = sheets.map((s) => ({ name: s.name, rows: s.rows.map(swap) }));
    const a = matchScheduleFile(janOnly(await exportedSheets()), ctx());
    const b = matchScheduleFile(moved, ctx());
    // Map order follows the columns, so compare the entries sorted by key.
    const sorted = (m: typeof a) => [...m.staffCells.entries()].map(([k, v]) => [k, v.value] as const).sort((x, y) => x[0].localeCompare(y[0]));
    expect(sorted(b)).toEqual(sorted(a));
    expect(b.dedCells.get("icu|2026-01-05")?.staffIds).toEqual(["c"]);
    expect(b.countCells.get("c1|2026-01-02")?.value).toBe(2);
  });

  it("the date repeated on two sheets counts once when both copies agree", async () => {
    const m = matchScheduleFile(await withFeb(), ctx({ range: { start: "2026-01-25", end: "2026-02-07" } }));
    const feb1 = m.staffCells.get("a|2026-02-01")!;
    expect(feb1.at.map((p) => p.sheet)).toEqual(["JAN 2026", "FEB 2026"]);
    expect(feb1.differs).toBeUndefined();
    expect(codes(m.flags)).not.toContain("repeated-date-differs");
  });

  it("two copies of a date that disagree are flagged and kept apart", async () => {
    const sheets = clone(await withFeb());
    const feb = sheets.find((s) => s.name === "FEB 2026")!;
    feb.rows[2][2] = "OR"; // AA on Feb 1 on the FEB sheet; the JAN sheet's copy is blank
    const m = matchScheduleFile(sheets, ctx({ range: { start: "2026-01-25", end: "2026-02-07" } }));
    const cell = m.staffCells.get("a|2026-02-01")!;
    expect(cell.differs).toEqual(["", "OR"]);
    expect(m.flags.find((f) => f.code === "repeated-date-differs")).toMatchObject({ date: "2026-02-01", staffId: "a" });
  });

  it("a month in the range with no sheet is flagged", async () => {
    const m = matchScheduleFile(janOnly(await exportedSheets()), ctx({ range: { start: "2026-01-01", end: "2026-02-28" } }));
    expect(m.flags.filter((f) => f.code === "month-missing").map((f) => f.date)).toEqual(["2026-02"]);
  });

  it("the one-column date block of the export (\"Thu 1/1\") is read too", async () => {
    const layout = { ...DEFAULT_PRINT_LAYOUT, splitDateDay: false };
    const m = matchScheduleFile(janOnly(await exportedSheets({ printLayout: layout })), ctx());
    expect(m.sheets[0].dayCol).toBeNull();
    expect(m.datesSeen).toHaveLength(31);
    expect(m.staffCells.get("a|2026-01-03")?.value).toMatchObject({ shiftTypeId: "call" });
  });
});

describe("matchScheduleFile: headers", () => {
  const sheet = (rows: RawCell[][], name = "JAN 2026"): RawSheet[] => [{ name, rows }];

  it("an unknown header is flagged and its column is not used", () => {
    const m = matchScheduleFile(sheet([["DATE", "AA", "ZZ"], [{ date: "2026-01-01" }, "OR", "OR"]]), ctx());
    expect(m.sheets[0].columns[1]).toMatchObject({ header: "ZZ", target: null, reason: "unknown" });
    expect(m.flags.find((f) => f.code === "unknown-header")).toMatchObject({ sheet: "JAN 2026", col: 3, cell: "C1" });
  });

  it("a header that could be two things is flagged, never guessed", () => {
    const staff = [...STAFF, { id: "d", initials: "ICU", name: "Ian Cu", aliases: [] }];
    const m = matchScheduleFile(sheet([["DATE", "ICU"], [{ date: "2026-01-01" }, "CC"]]), ctx({ staff }));
    expect(m.sheets[0].columns[0]).toMatchObject({ target: null, reason: "ambiguous" });
    expect(codes(m.flags)).toContain("ambiguous-header");
  });

  it("matches by name when the Setting says so, and by an alias either way", () => {
    const settings = { ...defaultMatchSettings("MM-DD"), staffMatchKey: "name" as const };
    const staff = STAFF.map((s) => (s.id === "b" ? { ...s, aliases: ["Dr. Baker"] } : s));
    const m = matchScheduleFile(sheet([["date", " alice  able ", "DR. BAKER", "AA"], [{ date: "2026-01-01" }, "OR", "X", "OR"]]), ctx({ settings, staff }));
    expect(m.sheets[0].columns.map((c) => c.target)).toEqual([{ kind: "staff", staffId: "a" }, { kind: "staff", staffId: "b" }, null]);
  });

  it("a saved layout maps a header first", () => {
    const layout = { columns: { [normalizeHeader("Doc A")]: { kind: "staff" as const, staffId: "a" } } };
    const m = matchScheduleFile(sheet([["DATE", "Doc A"], [{ date: "2026-01-01" }, "OR"]]), ctx({ layout }));
    expect(m.sheets[0].columns[0].target).toEqual({ kind: "staff", staffId: "a" });
  });

  it("a saved layout naming a staff member who no longer exists is not used", () => {
    const layout = { columns: { [normalizeHeader("Doc A")]: { kind: "staff" as const, staffId: "gone" } } };
    const m = matchScheduleFile(sheet([["DATE", "Doc A"], [{ date: "2026-01-01" }, "OR"]]), ctx({ layout }));
    expect(m.sheets[0].columns[0]).toMatchObject({ target: null, reason: "unknown" });
  });

  it("the same staff member in two columns: both are left out and flagged", () => {
    const m = matchScheduleFile(sheet([["DATE", "AA", "aa"], [{ date: "2026-01-01" }, "OR", "X"]]), ctx());
    expect(m.sheets[0].columns.map((c) => c.reason)).toEqual(["duplicate", "duplicate"]);
    expect(m.staffCells.has("a|2026-01-01")).toBe(false);
    expect(codes(m.flags)).toContain("duplicate-column");
  });

  it("a blank-header column holding only pay-period labels is ignored without a flag", () => {
    const m = matchScheduleFile(sheet([["DATE", "AA", null], [{ date: "2026-01-01" }, "OR", "PP#01"], [{ date: "2026-01-02" }, "OR", null]]), ctx());
    expect(m.sheets[0].columns.map((c) => c.target)).toEqual([{ kind: "staff", staffId: "a" }, { kind: "ignore" }]);
    expect(codes(m.flags)).not.toContain("unknown-header");
  });

  it("a blank-header column with other text in it is flagged", () => {
    const m = matchScheduleFile(sheet([["DATE", "AA", null], [{ date: "2026-01-01" }, "OR", "note"]]), ctx());
    expect(codes(m.flags)).toContain("unknown-header");
  });

  it("a sheet with no header row is flagged and skipped", () => {
    const m = matchScheduleFile(sheet([["hello"], ["world"]], "Notes"), ctx());
    expect(m.sheets).toHaveLength(0);
    expect(m.flags.find((f) => f.code === "no-header")).toMatchObject({ sheet: "Notes" });
  });

  it("the date and day header names come from Settings", () => {
    const settings = { ...defaultMatchSettings("MM-DD"), dateHeaders: ["Fecha"], dayHeaders: ["Día"] };
    const m = matchScheduleFile(sheet([["FECHA", "DÍA", "AA"], [{ date: "2026-01-01" }, "THU", "OR"]]), ctx({ settings }));
    expect([m.sheets[0].dateCol, m.sheets[0].dayCol]).toEqual([0, 1]);
  });
});

describe("matchScheduleFile: cells and rows", () => {
  const sheet = (rows: RawCell[][], name = "JAN 2026"): RawSheet[] => [{ name, rows }];
  const head: RawCell[] = ["DATE", "DAY", "AA", "ICU", "#"];

  it("an unknown shift code is flagged; a code in other letter case is accepted", () => {
    const m = matchScheduleFile(sheet([head, [{ date: "2026-01-01" }, "THU", "ZZZ", null, 0], [{ date: "2026-01-02" }, "FRI", "orl", null, 1]]), ctx());
    expect(m.staffCells.get("a|2026-01-01")?.value).toEqual({ kind: "unknown-code", text: "ZZZ" });
    expect(m.staffCells.get("a|2026-01-02")?.value).toEqual({ kind: "code", shiftTypeId: "orl", text: "orl" });
    expect(m.flags.find((f) => f.code === "unknown-code")).toMatchObject({ date: "2026-01-01", staffId: "a", row: 2, col: 3 });
  });

  it("initials no one has in a dedicated column are flagged", () => {
    const m = matchScheduleFile(sheet([head, [{ date: "2026-01-01" }, "THU", null, "CC, QQ", 0]]), ctx());
    expect(m.dedCells.get("icu|2026-01-01")).toMatchObject({ staffIds: ["c"], unknown: ["QQ"] });
    expect(codes(m.flags)).toContain("unknown-initials");
  });

  it("a count that is not a number is flagged", () => {
    const m = matchScheduleFile(sheet([head, [{ date: "2026-01-01" }, "THU", null, null, "two"]]), ctx());
    expect(m.countCells.get("c1|2026-01-01")).toMatchObject({ value: null, text: "two" });
    expect(codes(m.flags)).toContain("bad-count");
  });

  it("a formula in a schedule cell is flagged and its result used", () => {
    const m = matchScheduleFile(sheet([head, [{ date: "2026-01-01" }, "THU", { formula: "A1", result: "OR" }, null, 0]]), ctx());
    expect(m.staffCells.get("a|2026-01-01")?.value).toMatchObject({ shiftTypeId: "or" });
    expect(codes(m.flags)).toContain("formula-cell");
  });

  it("missing dates in the range are flagged; dates outside the range are not", () => {
    const rows: RawCell[][] = [head];
    for (let d = 1; d <= 31; d++) if (d !== 10) rows.push([{ date: `2026-01-${String(d).padStart(2, "0")}` }, null, null, null, 0]);
    const m = matchScheduleFile(sheet(rows), ctx({ range: { start: "2026-01-05", end: "2026-01-20" } }));
    expect(m.flags.filter((f) => f.code === "missing-date").map((f) => f.date)).toEqual(["2026-01-10"]);
  });

  it("a date twice on one sheet is flagged", () => {
    const m = matchScheduleFile(sheet([head, [{ date: "2026-01-01" }, "THU", "OR", null, 1], [{ date: "2026-01-01" }, "THU", "OR", null, 1]]), ctx());
    expect(codes(m.flags)).toContain("duplicate-date");
  });

  it("a row with data but no readable date is flagged; a footer line is not", () => {
    const m = matchScheduleFile(sheet([head, ["Jan 1?", null, "OR", null, null], ["Printed 11/16/2026 20:05", null, null, null, null]]), ctx());
    expect(m.flags.filter((f) => f.code === "bad-date").map((f) => f.row)).toEqual([2]);
  });

  it("a date that does not belong on the sheet is flagged and not read", () => {
    const m = matchScheduleFile(sheet([head, [{ date: "2026-03-15" }, "SUN", "OR", null, 1]]), ctx({ range: { start: "2026-01-01", end: "2026-03-31" } }));
    expect(codes(m.flags)).toContain("date-outside-sheet");
    expect(m.staffCells.has("a|2026-03-15")).toBe(false);
  });

  it("a DAY that does not match the date is flagged", () => {
    const m = matchScheduleFile(sheet([head, [{ date: "2026-01-01" }, "FRI", "OR", null, 1]]), ctx());
    expect(m.flags.find((f) => f.code === "day-mismatch")).toMatchObject({ date: "2026-01-01", row: 2 });
  });

  it("a repeated header row in the body is skipped", () => {
    const m = matchScheduleFile(sheet([head, [{ date: "2026-01-01" }, "THU", "OR", null, 1], head, [{ date: "2026-01-02" }, "FRI", "X", null, 0]]), ctx());
    expect(m.datesSeen).toEqual(["2026-01-01", "2026-01-02"]);
    expect(codes(m.flags).filter((c) => c !== "missing-date" && c !== "staff-no-column")).toEqual([]);
  });

  it("the sheet name pattern comes from Settings", () => {
    const settings = { ...defaultMatchSettings("MM-DD"), sheetNamePattern: "{MONTH} {YYYY}" };
    const m = matchScheduleFile(sheet([["DATE", "AA"], ["01-05", "OR"]], "January 2026"), ctx({ settings }));
    expect([m.sheets[0].year, m.sheets[0].month]).toEqual([2026, 0]);
    expect(m.staffCells.get("a|2026-01-05")?.value).toMatchObject({ shiftTypeId: "or" });
  });
});

describe("matchScheduleFile: text dates (csv)", () => {
  const csv = (rows: RawCell[][]): RawSheet[] => [{ name: "export.csv", rows }];

  it("a date with no year takes its year from the range", () => {
    const m = matchScheduleFile(csv([["DATE", "DAY", "AA"], ["12-31", "THU", "OR"], ["01-01", "FRI", "X"]]), ctx({ range: { start: "2026-12-20", end: "2027-01-10" } }));
    expect(m.staffCells.get("a|2026-12-31")?.value).toMatchObject({ shiftTypeId: "or" });
    expect(m.staffCells.get("a|2027-01-01")?.value).toMatchObject({ shiftTypeId: "x" });
  });

  it("02/03 is refused as ambiguous when both day orders are accepted and both fit", () => {
    const settings = { ...defaultMatchSettings("MM/DD"), dateColumnFormats: ["MM/DD" as const, "DD/MM" as const] };
    const m = matchScheduleFile(csv([["DATE", "AA"], ["02/03", "OR"]]), ctx({ settings, range: { start: "2026-02-01", end: "2026-03-31" } }));
    expect(m.flags.find((f) => f.code === "bad-date")?.message).toMatch(/could be/i);
    expect(m.datesSeen).toEqual([]);
  });

  it("only one accepted order: 02/03 is February 3", () => {
    const settings = { ...defaultMatchSettings("MM/DD"), dateColumnFormats: ["MM/DD" as const] };
    const m = matchScheduleFile(csv([["DATE", "AA"], ["02/03", "OR"]]), ctx({ settings, range: { start: "2026-02-01", end: "2026-03-31" } }));
    expect(m.datesSeen).toEqual(["2026-02-03"]);
  });

  it("full dates with a year are read in the accepted day order", () => {
    const m = matchScheduleFile(csv([["DATE", "AA"], ["2026-01-05", "OR"], ["1/6/2026", "X"]]), ctx());
    expect(m.datesSeen).toEqual(["2026-01-05", "2026-01-06"]);
  });
});
