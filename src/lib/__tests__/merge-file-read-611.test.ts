import { describe, it, expect } from "vitest";
import ExcelJS from "exceljs";
import { zipSync, strToU8 } from "fflate";
import { exportYearXlsx } from "../export-xlsx";
import { buildPrintedYear } from "../print-month-model";
import { input, NOW } from "./fixtures/export-input";
import { readScheduleFile, parseCsv, detectCsvFormat, DEFAULT_READ_LIMITS, type ReadLimits } from "../merge-file-read";

// Card #611 slice 1: reading an uploaded .xlsx or .csv into plain sheets, with every size cap
// applied before or while decoding, never after.

const exported = async () => exportYearXlsx(buildPrintedYear(input(), 2026, NOW));
const limits = (over: Partial<ReadLimits> = {}): ReadLimits => ({ ...DEFAULT_READ_LIMITS, ...over });

async function workbookBytes(build: (wb: ExcelJS.Workbook) => void): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  build(wb);
  return new Uint8Array((await wb.xlsx.writeBuffer()) as ArrayBuffer);
}

describe("readScheduleFile: xlsx", () => {
  it("reads our own export back: one sheet per month, title, header, real dates", async () => {
    const r = await readScheduleFile("MD schedule.xlsx", await exported(), limits());
    expect(r.ok).toBe(true);
    if (!r.ok || r.kind !== "xlsx") throw new Error("expected xlsx");
    expect(r.sheets.map((s) => s.name)).toEqual(["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].map((m) => `${m} 2026`));
    const jan = r.sheets[0];
    expect(jan.rows[0][0]).toBe("JANUARY 2026 SCHEDULE");
    expect(jan.rows[0][1] ?? null).toBeNull(); // merged title: only the master cell carries it
    expect(jan.rows[1].slice(0, 6)).toEqual(["DATE", "DAY", "AA", "CC", "ICU", "#"]);
    expect(jan.rows[2][0]).toEqual({ date: "2026-01-01" });
    expect(jan.rows[2][1]).toBe("THU");
    expect(jan.rows[3][2]).toBe("ORL");
    expect(jan.rows[2][5]).toBe("0"); // the export writes counts as text
    expect(jan.rows[12][6]).toMatch(/^PP#\d\d$/); // the pay-period strip, right of the table
  });

  it("refuses a file over the byte cap before reading it", async () => {
    const bytes = await exported();
    const r = await readScheduleFile("a.xlsx", bytes, limits({ maxBytes: bytes.length - 1 }));
    expect(r).toMatchObject({ ok: false, code: "too-large" });
  });

  it("refuses a workbook whose unzipped size is over the cap", async () => {
    const r = await readScheduleFile("a.xlsx", await exported(), limits({ maxUnzippedBytes: 10_000 }));
    expect(r).toMatchObject({ ok: false, code: "unzipped-too-large" });
  });

  it("measures the real inflated size, not the size the zip claims", async () => {
    // A highly compressible entry: small on disk, large once inflated.
    const bomb = zipSync({ "[Content_Types].xml": strToU8("<x/>"), "xl/big.xml": new Uint8Array(2_000_000) }, { level: 9 });
    expect(bomb.length).toBeLessThan(50_000);
    const r = await readScheduleFile("a.xlsx", bomb, limits({ maxUnzippedBytes: 1_000_000 }));
    expect(r).toMatchObject({ ok: false, code: "unzipped-too-large" });
  });

  it("refuses too many sheets, too many rows and too many cells", async () => {
    const bytes = await exported();
    expect(await readScheduleFile("a.xlsx", bytes, limits({ maxSheets: 11 }))).toMatchObject({ ok: false, code: "too-many-sheets" });
    expect(await readScheduleFile("a.xlsx", bytes, limits({ maxRows: 20 }))).toMatchObject({ ok: false, code: "too-many-rows" });
    expect(await readScheduleFile("a.xlsx", bytes, limits({ maxCells: 100 }))).toMatchObject({ ok: false, code: "too-many-cells" });
  });

  it("refuses a workbook with macros", async () => {
    const withMacro = zipSync({ "[Content_Types].xml": strToU8("<x/>"), "xl/vbaProject.bin": new Uint8Array(10) });
    expect(await readScheduleFile("a.xlsm", withMacro, limits())).toMatchObject({ ok: false, code: "macros" });
    expect(await readScheduleFile("a.xlsx", withMacro, limits())).toMatchObject({ ok: false, code: "macros" });
  });

  it("a damaged zip is refused, never thrown", async () => {
    const bytes = await exported();
    const cut = bytes.slice(0, Math.floor(bytes.length / 2));
    expect(await readScheduleFile("a.xlsx", cut, limits())).toMatchObject({ ok: false, code: "corrupt" });
    expect(await readScheduleFile("a.xlsx", new Uint8Array([1, 2, 3]), limits())).toMatchObject({ ok: false, code: "corrupt" });
  });

  it("keeps formulas visible, flattens rich text, hyperlinks and booleans to text", async () => {
    const bytes = await workbookBytes((wb) => {
      const ws = wb.addWorksheet("JAN 2026");
      ws.getCell("A1").value = { formula: "1+1", result: 2 };
      ws.getCell("B1").value = { richText: [{ text: "O" }, { text: "RL" }] };
      ws.getCell("C1").value = { text: "CALL", hyperlink: "https://example.com" };
      ws.getCell("D1").value = true;
      ws.getCell("E1").value = "  OR  ";
    });
    const r = await readScheduleFile("a.xlsx", bytes, limits());
    if (!r.ok) throw new Error(r.error);
    const row = r.sheets[0].rows[0];
    expect(row[0]).toEqual({ formula: "1+1", result: 2 });
    expect(row[1]).toBe("ORL");
    expect(row[2]).toBe("CALL");
    expect(row[3]).toBe("TRUE");
    expect(row[4]).toBe("  OR  "); // the matcher trims; the reader keeps the text as it is
  });

  it("refuses a file type it does not know", async () => {
    expect(await readScheduleFile("notes.pdf", new Uint8Array([37, 80, 68, 70]), limits())).toMatchObject({ ok: false, code: "unsupported-type" });
  });
});

describe("readScheduleFile: csv", () => {
  const enc = (s: string) => new TextEncoder().encode(s);

  it("reads a comma file and records how it was written", async () => {
    const r = await readScheduleFile("a.csv", enc("DATE,DAY,AA\r\n01-01,THU,HOL\r\n01-02,FRI,\r\n"), limits());
    if (!r.ok || r.kind !== "csv") throw new Error("expected csv");
    expect(r.csv).toEqual({ delimiter: ",", lineEnding: "\r\n", bom: false, encoding: "utf-8", trailingNewline: true });
    expect(r.sheets).toHaveLength(1);
    expect(r.sheets[0].name).toBe("a.csv");
    expect(r.sheets[0].rows).toEqual([["DATE", "DAY", "AA"], ["01-01", "THU", "HOL"], ["01-02", "FRI", null]]);
  });

  it("handles quotes, embedded delimiters, quotes and line breaks", () => {
    expect(parseCsv('a,"b,c","d""e","f\ng"\nh,,i', ",")).toEqual([["a", "b,c", 'd"e', "f\ng"], ["h", "", "i"]]);
  });

  it("detects semicolon and tab files, a UTF-8 BOM and LF endings", () => {
    expect(detectCsvFormat(enc("DATE;AA;BB\n01-01;OR;X\n"))).toMatchObject({ delimiter: ";", lineEnding: "\n", bom: false });
    expect(detectCsvFormat(enc("DATE\tAA\n01-01\tOR\n"))).toMatchObject({ delimiter: "\t" });
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, ...enc("DATE,AA\n")]);
    expect(detectCsvFormat(bom)).toMatchObject({ bom: true, encoding: "utf-8" });
  });

  it("a comma inside quotes does not decide the delimiter", () => {
    expect(detectCsvFormat(enc('"a,b,c,d";x;y\n"e,f,g,h";1;2\n'))).toMatchObject({ delimiter: ";" });
  });

  it("falls back to Windows-1252 when the bytes are not UTF-8, and reads UTF-16 with a BOM", async () => {
    const latin = new Uint8Array([...enc("DATE,AA\n01-01,Jos"), 0xe9, ...enc("\n")]);
    const r = await readScheduleFile("a.csv", latin, limits());
    if (!r.ok || r.kind !== "csv") throw new Error("expected csv");
    expect(r.csv.encoding).toBe("windows-1252");
    expect(r.sheets[0].rows[1][1]).toBe("José");

    const text = "DATE,AA\r\n01-01,OR\r\n";
    const u16 = new Uint8Array(2 + text.length * 2);
    u16[0] = 0xff;
    u16[1] = 0xfe;
    for (let i = 0; i < text.length; i++) u16[2 + i * 2] = text.charCodeAt(i);
    const r2 = await readScheduleFile("a.csv", u16, limits());
    if (!r2.ok || r2.kind !== "csv") throw new Error("expected csv");
    expect(r2.csv).toMatchObject({ encoding: "utf-16le", bom: true });
    expect(r2.sheets[0].rows[1]).toEqual(["01-01", "OR"]);
  });

  it("a per-layout override sets the delimiter and encoding", async () => {
    const r = await readScheduleFile("a.csv", enc("DATE|AA\n01-01|OR\n"), limits(), { delimiter: "|" });
    if (!r.ok || r.kind !== "csv") throw new Error("expected csv");
    expect(r.csv.delimiter).toBe("|");
    expect(r.sheets[0].rows[1]).toEqual(["01-01", "OR"]);
  });

  it("refuses too many rows or cells, and too many bytes", async () => {
    const big = "DATE,AA,BB\n" + "01-01,OR,X\n".repeat(50);
    expect(await readScheduleFile("a.csv", enc(big), limits({ maxRows: 40 }))).toMatchObject({ ok: false, code: "too-many-rows" });
    expect(await readScheduleFile("a.csv", enc(big), limits({ maxCells: 100 }))).toMatchObject({ ok: false, code: "too-many-cells" });
    expect(await readScheduleFile("a.csv", enc(big), limits({ maxBytes: 100 }))).toMatchObject({ ok: false, code: "too-large" });
  });

  it("a missing trailing newline is recorded so the file can be written back the same way", async () => {
    const r = await readScheduleFile("a.csv", enc("DATE,AA\n01-01,OR"), limits());
    if (!r.ok || r.kind !== "csv") throw new Error("expected csv");
    expect(r.csv.trailingNewline).toBe(false);
    expect(r.sheets[0].rows).toEqual([["DATE", "AA"], ["01-01", "OR"]]);
  });
});
