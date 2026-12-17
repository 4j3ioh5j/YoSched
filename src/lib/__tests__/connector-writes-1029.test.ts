import { describe, it, expect } from "vitest";
import {
  buildList, encodeList, parseList, preflight, cellMatches, refusalText, expectedOf,
  type ListRow, type ModelBook, type ModelCell,
} from "@/lib/connector-writes";
import type { RawCell, RawSheet } from "@/lib/merge-file-read";
import type { MatchedSheet } from "@/lib/merge-file-match";
import type { OriginalWrite } from "@/lib/merge-original";

// Card #1029 S3: the Get list and the macro's preflight model. Review #7462 (CRITICAL): checking only the written
// cells' old values lets a row inserted, a row deleted or columns reordered after Send put values on the wrong day
// or person when values repeat (blanks). The anchors (header block, the date and day column down to the last
// written row) must catch every such change, and an edit anywhere else must still pass.

const d = (iso: string) => ({ date: iso });
/** A month sheet: a title row, the header, then one row per day (or the given layout). */
function sheet(dates: (string | null)[], opts: { title?: string; extra?: RawCell[][] } = {}): RawSheet {
  const rows: RawCell[][] = [
    [opts.title ?? "January 2027", null, null, null, null],
    ["Date", "Day", "AB", "CD", "Notes"],
    ...dates.map((iso, i) => [iso ? d(iso) : null, iso ? "Mon" : null, null, i % 3 === 0 ? "D" : null, null] as RawCell[]),
  ];
  return { name: "Jan", rows };
}
const matched = (s: RawSheet, dates: (string | null)[]): MatchedSheet => ({
  name: s.name, year: 2027, month: 0, headerRow: 1, dateCol: 0, dayCol: 1,
  columns: [
    { col: 0, header: "Date", target: null }, { col: 1, header: "Day", target: null },
    { col: 2, header: "AB", target: { kind: "staff", staffId: "s-ab" } }, { col: 3, header: "CD", target: { kind: "staff", staffId: "s-cd" } },
    { col: 4, header: "Notes", target: null },
  ],
  dateRows: dates.flatMap((iso, i) => (iso ? [{ row: i + 2, iso }] : [])),
});
const write = (row: number, col: number, text: string, iso = "2027-01-01"): OriginalWrite => ({
  sheet: "Jan", row, col, value: text ? { kind: "text", text } : { kind: "empty" }, text, staffId: "s-ab", date: iso, shiftTypeId: text ? "t" : null,
});

const toModel = (c: RawCell | undefined): ModelCell => {
  if (c === null || c === undefined) return { value2: null };
  if (typeof c === "string" || typeof c === "number") return { value2: c };
  if ("formula" in c) return { ...toModel(c.result), formula: true };
  return { value2: Date.parse(`${c.date}T00:00:00Z`) / 86_400_000 + 25569, date: c.date };
};
const col = (n: number) => String.fromCharCode(65 + n);
function book(...sheets: RawSheet[]): ModelBook {
  const b: ModelBook = new Map();
  for (const s of sheets) {
    const m = new Map<string, ModelCell>();
    s.rows.forEach((row, r) => row.forEach((c, k) => m.set(`${col(k)}${r + 1}`, toModel(c))));
    b.set(s.name, m);
  }
  return b;
}
const clone = (s: RawSheet): RawSheet => ({ name: s.name, rows: s.rows.map((r) => [...r]) });

const JAN = Array.from({ length: 10 }, (_, i) => `2027-01-${String(i + 1).padStart(2, "0")}`);

function listFor(s: RawSheet, dates: (string | null)[], writes: OriginalWrite[]): ListRow[] {
  const r = buildList({ writes, sheets: [s], matched: [matched(s, dates)], maxCells: 100_000 });
  if (!r.ok) throw new Error(refusalText(r));
  return r.rows;
}

describe("the list: writes and anchors", () => {
  const s = sheet(JAN);
  const rows = listFor(s, JAN, [write(4, 2, "N"), write(6, 2, "D")]);

  it("each write carries the sent cell's old value and its new value", () => {
    expect(rows.filter((r) => r.t === "W")).toEqual([
      { t: "W", sheet: "Jan", ref: "C5", oldKind: "E", oldRaw: "", newKind: "S", newText: "N" },
      { t: "W", sheet: "Jan", ref: "C7", oldKind: "E", oldRaw: "", newKind: "S", newText: "D" },
    ]);
  });
  it("anchors: the whole header block (title row included) and the date and day column down to the last written row", () => {
    const a = rows.filter((r) => r.t === "A").map((r) => r.ref);
    expect(a).toEqual(expect.arrayContaining(["A1", "B1", "C1", "D1", "A2", "B2", "C2", "D2", "A3", "B3", "A7", "B7"]));
    expect(a).not.toContain("A8"); // below the last write: nothing to place
    expect(rows.find((r) => r.ref === "A3")).toEqual({ t: "A", sheet: "Jan", ref: "A3", oldKind: "D", oldRaw: "2027-01-01" });
  });
  it("the unchanged workbook passes", () => {
    expect(preflight(book(s), rows)).toBeNull();
  });
  it("an edit in a cell that is neither written nor an anchor passes (a file-side edit after the export)", () => {
    const m = clone(s);
    m.rows[3][3] = "X"; // CD's column, a day not written
    m.rows[5][4] = "a note";
    expect(preflight(book(m), rows)).toBeNull();
  });

  const fails = (label: string, mutate: (m: RawSheet) => void) =>
    it(`refuses: ${label}`, () => {
      const m = clone(s);
      mutate(m);
      expect(preflight(book(m), rows)).not.toBeNull();
    });
  fails("a row inserted above the dates", (m) => m.rows.splice(1, 0, [null, null, null, null, null]));
  fails("a row inserted among the dates (the written cells are blank, so only the anchors see it)", (m) => m.rows.splice(3, 0, [null, null, null, null, null]));
  fails("a row inserted just above a written row", (m) => m.rows.splice(4, 0, [null, null, null, null, null]));
  fails("a row deleted among the dates", (m) => m.rows.splice(3, 1));
  fails("two person columns swapped", (m) => m.rows.forEach((r) => ([r[2], r[3]] = [r[3], r[2]])));
  fails("a column inserted before the person columns", (m) => m.rows.forEach((r) => r.splice(2, 0, null)));
  fails("a person header renamed", (m) => { m.rows[1][2] = "AX"; });
  fails("the month title changed", (m) => { m.rows[0][0] = "February 2027"; });
  fails("a date changed", (m) => { m.rows[4][0] = d("2027-01-09"); });
  fails("a written cell no longer holds its old value", (m) => { m.rows[4][2] = "E"; });
  fails("a written cell now holds a formula with the same result", (m) => { m.rows[4][2] = { formula: "=\"\"", result: null }; });
  fails("the sheet renamed", (m) => { m.name = "January"; });

  it("a written cell inside a merged area (not its first cell) is refused", () => {
    const b = book(s);
    b.get("Jan")!.set("C5", { value2: null, mergedInside: true });
    expect(preflight(b, rows)).toEqual({ sheet: "Jan", ref: "C5", why: "merged" });
  });
});

describe("repeated dates and blank rows: an insertion still shifts the sequence", () => {
  it("two rows per day", () => {
    const dates = ["2027-01-01", "2027-01-01", "2027-01-02", "2027-01-02", "2027-01-03", "2027-01-03"];
    const s = sheet(dates);
    const rows = listFor(s, dates, [write(6, 2, "N", "2027-01-03")]);
    expect(preflight(book(s), rows)).toBeNull();
    const m = clone(s);
    m.rows.splice(3, 0, [d("2027-01-01"), "Mon", null, null, null]); // a third row for the 1st
    expect(preflight(book(m), rows)).not.toBeNull();
  });
  it("blank rows between days", () => {
    const dates = ["2027-01-01", null, "2027-01-02", null, "2027-01-03"];
    const s = sheet(dates);
    const rows = listFor(s, dates, [write(6, 2, "N", "2027-01-03")]);
    expect(preflight(book(s), rows)).toBeNull();
    const m = clone(s);
    m.rows.splice(4, 0, [null, null, null, null, null]);
    expect(preflight(book(m), rows)).not.toBeNull();
  });
  it("a formula date column is compared by its result", () => {
    const s = sheet(JAN);
    s.rows[3][0] = { formula: "=A3+1", result: d("2027-01-02") };
    const rows = listFor(s, JAN, [write(4, 2, "N")]);
    expect(rows.find((r) => r.ref === "A4")).toMatchObject({ oldKind: "D", oldRaw: "2027-01-02" });
    expect(preflight(book(s), rows)).toBeNull();
  });
});

describe("cells YoSched won't write from the spreadsheet", () => {
  it("a formula, a date or a long text in a written cell refuses the whole list, naming the cells", () => {
    const s = sheet(JAN);
    s.rows[2][2] = { formula: "=1", result: 1 };
    s.rows[3][2] = d("2027-01-05");
    s.rows[4][2] = "x".repeat(2001);
    const r = buildList({ writes: [write(2, 2, "N"), write(3, 2, "N"), write(4, 2, "N")], sheets: [s], matched: [matched(s, JAN)], maxCells: 100_000 });
    expect(r.ok).toBe(false);
    expect(refusalText(r)).toContain("Jan!C3 holds a formula; Jan!C4 holds a date; Jan!C5 holds a long text");
  });
  it("more cells to check than the File import limit → refused", () => {
    const s = sheet(JAN);
    const r = buildList({ writes: [write(9, 2, "N")], sheets: [s], matched: [matched(s, JAN)], maxCells: 10 });
    expect(r).toEqual({ ok: false, tooMany: true });
  });
  it("number and text old values keep their kind; an empty string is empty", () => {
    expect(expectedOf(7.25)).toEqual({ kind: "N", raw: "7.25" });
    expect(expectedOf(" D ")).toEqual({ kind: "S", raw: " D " });
    expect(expectedOf("")).toEqual({ kind: "E", raw: "" });
    expect(cellMatches({ value2: 7.25 }, "N", "7.25", true)).toBe(true);
    expect(cellMatches({ value2: "7.25" }, "N", "7.25", true)).toBe(false);
    expect(cellMatches({ value2: "D" }, "S", " D ", true)).toBe(false);
    expect(cellMatches({ value2: "" }, "E", "", true)).toBe(true);
  });
});

describe("the list's text", () => {
  const nasty = ["Tab\there", "Line\nbreak", "CR\rhere", "Back\\slash\\t", "Ünïcødé ✓ 'quoted' \"double\"", "\\"];
  it("round-trips every field (sheet names, texts, file name) through the macro's parser", () => {
    const rows: ListRow[] = nasty.map((t, i) => ({ t: "W", sheet: t, ref: `B${i + 2}`, oldKind: "S", oldRaw: t, newKind: "S", newText: `${t}!` }));
    rows.push({ t: "A", sheet: nasty[0], ref: "A1", oldKind: "D", oldRaw: "2027-01-01" });
    const header = { exportId: "e-1", sentSha256: "a".repeat(64), stamp: "v1:e-1", fileName: "Rota\t2027\n.xlsx" };
    const text = encodeList(header, rows);
    for (const line of text.split("\n").slice(0, -1)) expect(line.split("\t").length === 7 || line.startsWith("END\t")).toBe(true);
    expect(parseList(text)).toEqual({ header, rows });
  });
  it("a cut-off list is not a list", () => {
    const rows: ListRow[] = [{ t: "A", sheet: "S", ref: "A1", oldKind: "E", oldRaw: "" }, { t: "A", sheet: "S", ref: "A2", oldKind: "E", oldRaw: "" }];
    const text = encodeList({ exportId: "e", sentSha256: "b".repeat(64), stamp: "v1:e", fileName: "f.xlsx" }, rows);
    const lines = text.split("\n");
    expect(parseList(lines.slice(0, 2).join("\n"))).toBeNull();
    expect(parseList(text.replace("END\t2", "END\t3"))).toBeNull();
    expect(parseList(lines.filter((_, i) => i !== 1).join("\n"))).toBeNull();
  });
});
