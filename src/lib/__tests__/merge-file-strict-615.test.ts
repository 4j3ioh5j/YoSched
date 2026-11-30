import { describe, it, expect } from "vitest";
import { zipSync, strToU8 } from "fflate";
import ExcelJS from "exceljs";
import { readScheduleFile, scanZip, parseCsv, DEFAULT_READ_LIMITS, type ReadLimits, type RawCell, type RawSheet } from "../merge-file-read";
import { matchScheduleFile, defaultMatchSettings, type MatchContext } from "../merge-file-match";

// Card #615: the code reviewer's four warnings on card #611 slice 1. Limits stop decoding while
// it runs; a damaged CSV is refused; a sheet year or a date column is never guessed.

const limits = (over: Partial<ReadLimits> = {}): ReadLimits => ({ ...DEFAULT_READ_LIMITS, ...over });
const enc = (s: string) => new TextEncoder().encode(s);

describe("limits apply while decoding", () => {
  it("no inflated chunk is much larger than the cap, and inflating stops soon after it", () => {
    const bomb = zipSync({ "[Content_Types].xml": strToU8("<x/>"), "xl/big.xml": new Uint8Array(8 * 1024 * 1024) }, { level: 9 });
    const cap = 1024 * 1024;
    const chunks: number[] = [];
    const r = scanZip(bomb, { ...limits(), maxUnzippedBytes: cap }, (n) => chunks.push(n));
    expect(r).toMatchObject({ ok: false, code: "unzipped-too-large" });
    expect(Math.max(...chunks)).toBeLessThanOrEqual(cap);
    expect(chunks.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(2 * cap);
  });

  it("rows and filled cells are counted from the sheet XML before the workbook is parsed", async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("JAN 2026");
    for (let r = 1; r <= 50; r++) for (let c = 1; c <= 4; c++) ws.getCell(r, c).value = "OR";
    const bytes = new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
    expect(scanZip(bytes, { ...limits(), maxRows: 40 })).toMatchObject({ ok: false, code: "too-many-rows" });
    expect(scanZip(bytes, { ...limits(), maxCells: 150 })).toMatchObject({ ok: false, code: "too-many-cells" });
    expect(scanZip(bytes, limits())).toEqual({ ok: true });
  });

  // Review round 2 (#3545): structures exceljs expands on load must be bounded before it loads.
  const book = async (fill: (ws: ExcelJS.Worksheet) => void) => {
    const wb = new ExcelJS.Workbook();
    fill(wb.addWorksheet("JAN 2026"));
    return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
  };

  it("formula cells with no cached value count as cells", async () => {
    const bytes = await book((ws) => { for (let r = 1; r <= 10; r++) ws.getCell(r, 1).value = { formula: "1+1" } as ExcelJS.CellFormulaValue; });
    expect(scanZip(bytes, { ...limits(), maxCells: 5 })).toMatchObject({ ok: false, code: "too-many-cells" });
  });

  it("a sparse row number counts as that many rows", async () => {
    const bytes = await book((ws) => { ws.getCell("A10").value = "OR"; });
    expect(scanZip(bytes, { ...limits(), maxRows: 3 })).toMatchObject({ ok: false, code: "too-many-rows" });
  });

  it("a merged range counts every cell it covers, and its last row", async () => {
    const bytes = await book((ws) => { ws.getCell("A1").value = "x"; ws.mergeCells("A1:Z50"); });
    expect(scanZip(bytes, { ...limits(), maxCells: 100 })).toMatchObject({ ok: false, code: "too-many-cells" });
    expect(scanZip(bytes, { ...limits(), maxRows: 20 })).toMatchObject({ ok: false, code: "too-many-rows" });
  });

  it("a cell far to the right counts its whole row width", async () => {
    const bytes = await book((ws) => { ws.getCell("ZZ1").value = "x"; });
    expect(scanZip(bytes, { ...limits(), maxCells: 100 })).toMatchObject({ ok: false, code: "too-many-cells" });
  });

  it("our own export still passes the preflight with the default limits", async () => {
    const { exportYearXlsx } = await import("../export-xlsx");
    const { buildPrintedYear } = await import("../print-month-model");
    const { input, NOW } = await import("./fixtures/export-input");
    expect(scanZip(await exportYearXlsx(buildPrintedYear(input(), 2026, NOW)), limits())).toEqual({ ok: true });
  });

  it("too many worksheets are refused from the zip listing", () => {
    const files: Record<string, Uint8Array> = { "[Content_Types].xml": strToU8("<x/>") };
    for (let i = 1; i <= 5; i++) files[`xl/worksheets/sheet${i}.xml`] = strToU8("<worksheet/>");
    expect(scanZip(zipSync(files), { ...limits(), maxSheets: 4 })).toMatchObject({ ok: false, code: "too-many-sheets" });
  });

  it("a CSV stops at the row and cell caps while parsing", () => {
    const big = "a,b\n".repeat(100);
    expect(() => parseCsv(big, ",", { maxRows: 10, maxCells: Infinity })).toThrow(/rows/);
    expect(() => parseCsv(big, ",", { maxRows: Infinity, maxCells: 15 })).toThrow(/cells/);
  });
});

describe("a damaged CSV is refused", () => {
  it("an open quote that never closes", async () => {
    expect(() => parseCsv('DATE,AA\n01-01,"OR\n', ",")).toThrow(/never closed/);
    expect(await readScheduleFile("a.csv", enc('DATE,AA\n01-01,"OR\n'), limits())).toMatchObject({ ok: false, code: "corrupt" });
  });

  it("text right after a closing quote", async () => {
    expect(() => parseCsv('DATE,AA\n01-01,"OR"X\n', ",")).toThrow(/closing quote/);
    expect(await readScheduleFile("a.csv", enc('DATE,AA\n01-01,"OR"X\n'), limits())).toMatchObject({ ok: false, code: "corrupt" });
  });

  it("a well-formed quoted file still reads, an empty quoted field at the end included", () => {
    expect(parseCsv('a,"b"\n"c",""', ",")).toEqual([["a", "b"], ["c", ""]]);
  });
});

describe("the matcher never guesses", () => {
  const STAFF = [{ id: "a", initials: "AA", name: "Alice Able", aliases: [] as string[] }];
  const SHIFTS = [{ id: "or", code: "OR", dedicatedColumn: false }];
  const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
    staff: STAFF, shiftTypes: SHIFTS, aggColumns: [], countColumns: [],
    settings: defaultMatchSettings("MM-DD"), layout: null, range: { start: "2026-01-01", end: "2027-01-31" }, ...over,
  });
  const sheet = (name: string, rows: RawCell[][]): RawSheet[] => [{ name, rows }];

  it("a sheet named only by month, with two range years holding that month, does not pick a year", () => {
    const settings = { ...defaultMatchSettings("MM-DD"), sheetNamePattern: "{MON}" };
    const m = matchScheduleFile(sheet("JAN", [["DATE", "AA"], ["01-15", "OR"]]), ctx({ settings }));
    expect(m.staffCells.size).toBe(0);
    expect(m.flags.find((f) => f.code === "bad-date")?.message).toMatch(/2026-01-15 or 2027-01-15/);
  });

  it("with one range year holding the month, the year is that one", () => {
    const settings = { ...defaultMatchSettings("MM-DD"), sheetNamePattern: "{MON}" };
    const m = matchScheduleFile(sheet("JAN", [["DATE", "AA"], ["01-15", "OR"]]), ctx({ settings, range: { start: "2026-01-01", end: "2026-12-31" } }));
    expect(m.sheets[0]).toMatchObject({ year: 2026, month: 0 });
    expect(m.staffCells.get("a|2026-01-15")?.value).toMatchObject({ shiftTypeId: "or" });
  });

  it("two DATE columns: the sheet is flagged and not read", () => {
    const rows: RawCell[][] = [["DATE", "AA", "DATE"], [{ date: "2026-01-01" }, "OR", { date: "2026-01-02" }]];
    const m = matchScheduleFile(sheet("JAN 2026", rows), ctx());
    expect(m.sheets).toHaveLength(0);
    expect(m.flags.find((f) => f.code === "ambiguous-date-column")).toMatchObject({ sheet: "JAN 2026", cell: "C1" });
  });

  // Card #611 slice 4: the choice is made for each upload; a saved layout's position is not used.
  it("the date column chosen for this upload settles it", () => {
    const rows: RawCell[][] = [["DATE", "AA", "DATE"], [{ date: "2026-01-01" }, "OR", { date: "2026-01-02" }]];
    const m = matchScheduleFile(sheet("JAN 2026", rows), ctx({ dateCols: { "JAN 2026": 2 } }));
    expect(m.sheets[0].dateCol).toBe(2);
    expect(m.staffCells.get("a|2026-01-02")?.value).toMatchObject({ shiftTypeId: "or" });
    expect(m.staffCells.has("a|2026-01-01")).toBe(false);
  });
});

// Review round 3 (#3549): every valid way to write an attribute is read, not only r="…".
describe("the preflight reads attributes the way an XML parser does", () => {
  const sheetZip = (body: string) =>
    zipSync({
      "[Content_Types].xml": strToU8("<x/>"),
      "xl/worksheets/sheet1.xml": strToU8(`<?xml version="1.0"?><worksheet><sheetData>${body}</sheetData></worksheet>`),
    }, { level: 0 });
  const cap = { ...limits(), maxCells: 100 };

  it("single quotes", () => {
    expect(scanZip(sheetZip(`<row r='1'><c r='ZZ1'><v>1</v></c></row>`), cap)).toMatchObject({ ok: false, code: "too-many-cells" });
    expect(scanZip(sheetZip(`<row r='500'><c r='A500'/></row>`), { ...limits(), maxRows: 100 })).toMatchObject({ ok: false, code: "too-many-rows" });
  });

  it("spaces around the equals sign", () => {
    expect(scanZip(sheetZip(`<row r = "1"><c r =\n'ZZ1'><v>1</v></c></row>`), cap)).toMatchObject({ ok: false, code: "too-many-cells" });
  });

  it("character references in the value", () => {
    expect(scanZip(sheetZip(`<row r="1"><c r="&#90;&#x5A;1"><v>1</v></c></row>`), cap)).toMatchObject({ ok: false, code: "too-many-cells" });
  });

  it("a merged range written any of those ways", () => {
    const body = `<row r="1"><c r="A1"/></row>`;
    for (const merge of [`<mergeCell ref='A1:Z50'/>`, `<mergeCell ref = "A1:Z50"/>`, `<mergeCell ref="A1&#58;Z50"/>`]) {
      const bytes = sheetZip(`${body}</sheetData><mergeCells count="1">${merge}</mergeCells><sheetData>`);
      expect(scanZip(bytes, cap), merge).toMatchObject({ ok: false, code: "too-many-cells" });
    }
  });

  it("a namespace prefix on the element, and a > inside another quoted value", () => {
    expect(scanZip(sheetZip(`<x:row r="1"><x:c r="ZZ1"/></x:row>`), cap)).toMatchObject({ ok: false, code: "too-many-cells" });
    expect(scanZip(sheetZip(`<row r="1"><c s="a>b" r="ZZ1"/></row>`), cap)).toMatchObject({ ok: false, code: "too-many-cells" });
  });

  // Review round 4 (#3551): a prefixed attribute ending in "r" is not the cell reference.
  it("an attribute name is read whole, never by its last letters", () => {
    for (const c of [`<c é:r="A1" r="ZZ1"/>`, `<c x:r="A1" r="ZZ1"/>`, `<c xr="A1" r="ZZ1"/>`, `<c é:r='A1' r = 'ZZ1'/>`]) {
      expect(scanZip(sheetZip(`<row r="1">${c}</row>`), cap), c).toMatchObject({ ok: false, code: "too-many-cells" });
    }
    expect(scanZip(sheetZip(`<row x:r="9000" r="1"><c r="A1"/></row>`), { ...limits(), maxRows: 100 })).toEqual({ ok: true });
    expect(scanZip(sheetZip(`<row r="1"><c r="A1"/></row></sheetData><mergeCells><mergeCell é:ref="A1:A2" ref="A1:Z50"/></mergeCells><sheetData>`), cap)).toMatchObject({ ok: false, code: "too-many-cells" });
  });

  it("tags split across inflated chunks are still counted whole", () => {
    // Small slices (256 bytes) of a stored entry: many tags straddle a chunk boundary.
    let body = "";
    for (let r = 1; r <= 60; r++) body += `<row r = '${r}'><c s="q>q" r = '&#90;&#90;${r}'/></row>`;
    const small = { ...limits(), maxUnzippedBytes: 512 * 1024 };
    expect(scanZip(sheetZip(body), { ...small, maxCells: 60 * 702 - 1 })).toMatchObject({ ok: false, code: "too-many-cells" });
    expect(scanZip(sheetZip(body), { ...small, maxRows: 59 })).toMatchObject({ ok: false, code: "too-many-rows" });
    expect(scanZip(sheetZip(body), { ...small, maxCells: 60 * 702 })).toEqual({ ok: true });
  });
});
