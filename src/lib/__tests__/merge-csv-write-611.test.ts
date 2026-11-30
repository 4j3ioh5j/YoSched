import { describe, it, expect } from "vitest";
import { encodeCsv, csvCell } from "../merge-csv-write";
import { detectCsvFormat, parseCsv, type CsvFormat } from "../merge-file-read";

// Card #611 slice 6b-1: a merged CSV is written in the uploaded file's own format: the same
// delimiter, line ending, BOM, trailing newline and encoding. Quoting is minimal and exact; a
// character the encoding cannot hold refuses the file, never a silent "?".

const rows = [["DATE", "DAY", "AA", "Dr, B"], ["2026-12-07", "Mon", "OR", 'say "hi"'], ["2026-12-08", "Tue", "", "two\nlines"]];
const fmt = (over: Partial<CsvFormat> = {}): CsvFormat => ({ delimiter: ",", lineEnding: "\r\n", bom: false, encoding: "utf-8", trailingNewline: true, ...over });
const bytes = (r: ReturnType<typeof encodeCsv>) => { if (!r.ok) throw new Error(r.error); return r.bytes; };

describe("csvCell", () => {
  it("quotes only when needed: the delimiter, a quote, a line break, or edge spaces", () => {
    expect(csvCell("OR", ",")).toBe("OR");
    expect(csvCell("Dr, B", ",")).toBe('"Dr, B"');
    expect(csvCell("Dr, B", ";")).toBe("Dr, B");
    expect(csvCell('say "hi"', ",")).toBe('"say ""hi"""');
    expect(csvCell("two\nlines", ",")).toBe('"two\nlines"');
    expect(csvCell(" pad", ",")).toBe('" pad"');
  });
});

describe("encodeCsv round trips through the reader", () => {
  it.each([
    [",", "\r\n"], [";", "\n"], ["\t", "\r"], ["|", "\r\n"],
  ] as const)("delimiter %j, line ending %j", (delimiter, lineEnding) => {
    const out = bytes(encodeCsv(rows, fmt({ delimiter, lineEnding })));
    const back = detectCsvFormat(out, { delimiter });
    expect(back).toMatchObject({ delimiter, lineEnding, bom: false, encoding: "utf-8", trailingNewline: true });
    expect(parseCsv(back.text, delimiter)).toEqual(rows);
  });
  it("no trailing newline when the upload had none", () => {
    const out = bytes(encodeCsv(rows, fmt({ trailingNewline: false })));
    expect(detectCsvFormat(out).trailingNewline).toBe(false);
  });
  it("a UTF-8 BOM is kept", () => {
    const out = bytes(encodeCsv(rows, fmt({ bom: true })));
    expect([...out.slice(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(detectCsvFormat(out)).toMatchObject({ bom: true, encoding: "utf-8" });
  });
  it.each(["utf-16le", "utf-16be"] as const)("%s with a BOM round trips", (encoding) => {
    const out = bytes(encodeCsv(rows, fmt({ encoding, bom: true })));
    expect(detectCsvFormat(out)).toMatchObject({ encoding, bom: true });
    expect(parseCsv(detectCsvFormat(out).text, ",")).toEqual(rows);
  });
  it.each(["utf-16le", "utf-16be"] as const)("%s without a BOM round trips when the encoding is given", (encoding) => {
    const out = bytes(encodeCsv(rows, fmt({ encoding, bom: false })));
    expect(parseCsv(detectCsvFormat(out, { encoding }).text, ",")).toEqual(rows);
  });
  it("UTF-16 bytes are exact", () => {
    expect([...bytes(encodeCsv([["é"]], fmt({ encoding: "utf-16le", trailingNewline: false })))]).toEqual([0xe9, 0x00]);
    expect([...bytes(encodeCsv([["é"]], fmt({ encoding: "utf-16be", trailingNewline: false })))]).toEqual([0x00, 0xe9]);
  });
  it("windows-1252: exact bytes, including the 0x80–0x9F characters", () => {
    expect([...bytes(encodeCsv([["é€—"]], fmt({ encoding: "windows-1252", trailingNewline: false })))]).toEqual([0xe9, 0x80, 0x97]);
    const out = bytes(encodeCsv(rows, fmt({ encoding: "windows-1252" })));
    expect(parseCsv(detectCsvFormat(out, { encoding: "windows-1252" }).text, ",")).toEqual(rows);
  });
  it("a character windows-1252 cannot hold refuses the file, naming it", () => {
    const r = encodeCsv([["Zoë", "日本"]], fmt({ encoding: "windows-1252" }));
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/日/);
  });
});
