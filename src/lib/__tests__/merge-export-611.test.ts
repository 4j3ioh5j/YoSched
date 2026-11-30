import { describe, it, expect } from "vitest";
import { input, NOW } from "./fixtures/export-input";
import { monthsTouched, buildYoSchedXlsx, buildYoSchedCsvRows } from "../merge-export";
import { readScheduleFile, DEFAULT_READ_LIMITS } from "../merge-file-read";
import { matchScheduleFile, defaultMatchSettings } from "../merge-file-match";
import { encodeCsv } from "../merge-csv-write";

// Card #611 slice 6b-1: the merged file in YoSched's own format. Excel: whole calendar months,
// the same builder and writer as Export year. CSV: one stable header (by person and special
// column, never by position), each selected date once, with an unambiguous ISO date. Both read
// back through our own reader to the same YoSched cells.

const STAFF = [
  { id: "a", initials: "AA", name: "A", aliases: [] as string[] },
  { id: "b", initials: "BB", name: "B", aliases: [] as string[] },
  { id: "c", initials: "CC", name: "C", aliases: [] as string[] },
];
const ctx = (range: { start: string; end: string }) => ({
  staff: STAFF,
  shiftTypes: input().shiftTypes.map((s) => ({ id: s.id, code: s.code, dedicatedColumn: !!s.dedicatedColumn })),
  aggColumns: [], countColumns: [], settings: defaultMatchSettings("MM-DD"), layout: null, range,
});
const LIMITS = { maxSheets: 60, maxRows: 2000, maxCells: 500_000, maxBytes: 40 * 1024 * 1024, upload: DEFAULT_READ_LIMITS };

describe("monthsTouched", () => {
  it("every calendar month the range touches, across a year end", () => {
    expect(monthsTouched({ start: "2025-12-20", end: "2026-02-01" })).toEqual([{ year: 2025, month: 11 }, { year: 2026, month: 0 }, { year: 2026, month: 1 }]);
  });
});

describe("Excel, YoSched format", () => {
  it("whole months, one sheet each, read back to the same cells", async () => {
    const r = await buildYoSchedXlsx(input(), monthsTouched({ start: "2026-01-02", end: "2026-01-03" }), NOW, LIMITS);
    if (!r.ok) throw new Error(r.error);
    const read = await readScheduleFile("out.xlsx", r.bytes, DEFAULT_READ_LIMITS);
    if (!read.ok) throw new Error(read.error);
    expect(read.sheets.map((s) => s.name)).toEqual(["JAN 2026"]);
    const m = matchScheduleFile(read.sheets, ctx({ start: "2026-01-01", end: "2026-01-31" }));
    expect(m.staffCells.get("a|2026-01-02")?.value).toMatchObject({ shiftTypeId: "orl" });
    expect(m.staffCells.get("a|2026-01-03")?.value).toMatchObject({ shiftTypeId: "call" });
  });
  it("too many months or cells is refused before the workbook is built", async () => {
    expect(await buildYoSchedXlsx(input(), monthsTouched({ start: "2026-01-01", end: "2026-03-01" }), NOW, { ...LIMITS, maxSheets: 2 })).toMatchObject({ ok: false });
    expect(await buildYoSchedXlsx(input(), monthsTouched({ start: "2026-01-01", end: "2026-01-31" }), NOW, { ...LIMITS, maxCells: 10 })).toMatchObject({ ok: false });
  });
});

describe("CSV, YoSched format", () => {
  it("one header, each selected date once (ISO), read back to the same cells", async () => {
    const rows = buildYoSchedCsvRows(input(), { start: "2026-01-02", end: "2026-01-05" }, NOW);
    expect(rows[0].slice(0, 2)).toEqual(["DATE", "DAY"]);
    expect(rows.slice(1).map((r) => r[0])).toEqual(["2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05"]);
    const enc = encodeCsv(rows, { delimiter: ",", lineEnding: "\r\n", bom: false, encoding: "utf-8", trailingNewline: true });
    if (!enc.ok) throw new Error(enc.error);
    const read = await readScheduleFile("out.csv", enc.bytes, DEFAULT_READ_LIMITS);
    if (!read.ok) throw new Error(read.error);
    const m = matchScheduleFile(read.sheets, ctx({ start: "2026-01-02", end: "2026-01-05" }));
    expect(m.staffCells.get("a|2026-01-02")?.value).toMatchObject({ shiftTypeId: "orl" });
    expect(m.flags.filter((f) => f.code === "bad-date" || f.code === "date-outside-sheet" || f.code === "missing-date")).toEqual([]);
  });
  it("a column that prints in one month only keeps its own header; values never shift columns", () => {
    // C is inactive and works in January only: C's column prints in January, not in February.
    const rows = buildYoSchedCsvRows(input({ assignments: [...input().assignments, { staffId: "a", date: "2026-02-02", shiftTypeId: "or", code: "OR" }] }), { start: "2026-01-30", end: "2026-02-02" }, NOW);
    const head = rows[0];
    const col = (label: string) => head.indexOf(label);
    expect(col("AA")).toBeGreaterThan(1);
    const feb2 = rows.find((r) => r[0] === "2026-02-02")!;
    expect(feb2[col("AA")]).toBe("OR");
    if (col("CC") >= 0) expect(feb2[col("CC")]).toBe("");
  });
  it("a range across a year end has unambiguous dates", () => {
    const rows = buildYoSchedCsvRows(input(), { start: "2025-12-31", end: "2026-01-01" }, NOW);
    expect(rows.slice(1).map((r) => r[0])).toEqual(["2025-12-31", "2026-01-01"]);
  });
});

// Review #3637: the row limit counts every row the workbook really has (title, header, footer).
describe("Excel limits count the real worksheet rows", () => {
  it("a 31-day month with a 33-row limit is refused (its title and footer rows count too)", async () => {
    const r = await buildYoSchedXlsx(input(), monthsTouched({ start: "2026-01-01", end: "2026-01-31" }), NOW, { ...LIMITS, maxRows: 33, upload: { ...DEFAULT_READ_LIMITS, maxRows: 33 } });
    expect(r.ok).toBe(false);
  });
});

// Review #3650: the merged file is read back with exactly the limits a later upload meets.
describe("the merged file passes a later upload's limits", () => {
  it("a workbook larger unpacked than the upload limit is refused", async () => {
    const r = await buildYoSchedXlsx(input(), monthsTouched({ start: "2026-01-01", end: "2026-01-31" }), NOW, { ...LIMITS, upload: { ...DEFAULT_READ_LIMITS, maxUnzippedBytes: 2000 } });
    expect(r.ok).toBe(false);
  });
});
