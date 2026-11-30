import { describe, it, expect } from "vitest";
import { unzipSync } from "fflate";
import { input, NOW } from "./fixtures/export-input";
import { buildOriginal } from "../merge-original";
import { exportYearXlsx } from "../export-xlsx";
import { buildPrintedMonth, type ExportScheduleInput } from "../print-month-model";
import { readScheduleFile, DEFAULT_READ_LIMITS, detectCsvFormat, parseCsv } from "../merge-file-read";
import { matchScheduleFile, defaultMatchSettings, type MatchResult } from "../merge-file-match";
import { encodeCsv } from "../merge-csv-write";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";

// Card #611 slice 6b-2a: the merged file in the upload's own layout. The upload here is YoSched's
// own January export; YoSched then changes; the merged file gets YoSched's values in exactly the
// matched cells, and every other part of the workbook is unchanged.

const STAFF = [
  { id: "a", initials: "AA", name: "A", aliases: [] as string[] },
  { id: "b", initials: "BB", name: "B", aliases: [] as string[] },
  { id: "c", initials: "CC", name: "C", aliases: [] as string[] },
];
const RANGE = { start: "2026-01-01", end: "2026-01-31" };
const ctx = () => ({
  staff: STAFF,
  shiftTypes: input().shiftTypes.map((s) => ({ id: s.id, code: s.code, dedicatedColumn: !!s.dedicatedColumn })),
  aggColumns: [], countColumns: [{ id: "c1", label: "#" }], settings: defaultMatchSettings("MM-DD"), layout: null, range: RANGE,
});
async function upload() {
  const bytes = await exportYearXlsx([buildPrintedMonth(input(), 2026, 0, NOW)]);
  const read = await readScheduleFile("MD.xlsx", bytes, DEFAULT_READ_LIMITS);
  if (!read.ok) throw new Error(read.error);
  return { bytes, read, match: matchScheduleFile(read.sheets, ctx()) };
}
// YoSched now: A's Jan 2 changes ORL → CALL; A's Jan 3 CALL is removed.
const now = (): ExportScheduleInput => input({
  assignments: input().assignments.filter((x) => !(x.staffId === "a" && (x.date === "2026-01-02" || x.date === "2026-01-03")))
    .concat([{ staffId: "a", date: "2026-01-02", shiftTypeId: "call", code: "CALL" }]),
});
const settings = (over = {}) => ({ ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" as const, ...over });

async function readBack(bytes: Uint8Array): Promise<MatchResult> {
  const r = await readScheduleFile("out.xlsx", bytes, DEFAULT_READ_LIMITS);
  if (!r.ok) throw new Error(r.error);
  return matchScheduleFile(r.sheets, ctx());
}

describe("buildOriginal, Excel", () => {
  it("YoSched's values land in the matched cells; a nonblank cell YoSched has empty is cleared", async () => {
    const u = await upload();
    const out = await buildOriginal({ ...u, input: now(), range: RANGE, settings: settings(), now: NOW, allInitials: ctx().staff.map((s) => s.initials) });
    if (!out.ok) throw new Error(out.error);
    const m = await readBack(out.bytes);
    expect(m.staffCells.get("a|2026-01-02")?.value).toMatchObject({ shiftTypeId: "call" });
    expect(m.staffCells.get("a|2026-01-03")?.text ?? "").toBe("");
  });
  it("every part but the edited worksheet keeps its exact bytes (styles, workbook, shared strings)", async () => {
    const u = await upload();
    const out = await buildOriginal({ ...u, input: now(), range: RANGE, settings: settings(), now: NOW, allInitials: ctx().staff.map((s) => s.initials) });
    if (!out.ok) throw new Error(out.error);
    const before = unzipSync(u.bytes);
    const after = unzipSync(out.bytes);
    expect(Object.keys(after)).toEqual(Object.keys(before));
    const changed = Object.keys(before).filter((k) => before[k].length !== after[k].length || before[k].some((b, i) => after[k][i] !== b));
    expect(changed).toEqual(["xl/worksheets/sheet1.xml"]);
  });
  it("nothing to change → the file comes back with no part changed", async () => {
    const u = await upload();
    const out = await buildOriginal({ ...u, input: input(), range: RANGE, settings: settings(), now: NOW, allInitials: ctx().staff.map((s) => s.initials) });
    if (!out.ok) throw new Error(out.error);
    const before = unzipSync(u.bytes);
    const after = unzipSync(out.bytes);
    expect(Object.keys(before).every((k) => before[k].length === after[k].length && before[k].every((b, i) => after[k][i] === b))).toBe(true);
  });
  it("blank cells: 'leave' keeps a blank cell blank; 'fill' writes YoSched's value", async () => {
    // A's January 6 is blank in the upload; YoSched now has OR there.
    const u = await upload();
    const yo = input({ assignments: [...input().assignments, { staffId: "a", date: "2026-01-06", shiftTypeId: "or", code: "OR" }] });
    expect(u.match.staffCells.get("a|2026-01-06")?.text ?? "").toBe("");
    const leave = await buildOriginal({ ...u, input: yo, range: RANGE, settings: settings({ exportBlankCells: "leave" }), now: NOW, allInitials: ctx().staff.map((s) => s.initials) });
    const fill = await buildOriginal({ ...u, input: yo, range: RANGE, settings: settings({ exportBlankCells: "fill" }), now: NOW, allInitials: ctx().staff.map((s) => s.initials) });
    if (!leave.ok || !fill.ok) throw new Error("refused");
    expect((await readBack(leave.bytes)).staffCells.get("a|2026-01-06")?.text ?? "").toBe("");
    expect((await readBack(fill.bytes)).staffCells.get("a|2026-01-06")?.value).toMatchObject({ shiftTypeId: "or" });
  });
  it("a count column is left as the file has it (card #627: worked out by YoSched, never written)", async () => {
    const u = await upload();
    const out = await buildOriginal({ ...u, input: now(), range: RANGE, settings: settings(), now: NOW, allInitials: ctx().staff.map((s) => s.initials) });
    if (!out.ok) throw new Error(out.error);
    const m = await readBack(out.bytes);
    // Jan 2: A's ORL became CALL, so YoSched's # (OR and ORL) is now 1, but the file keeps its 2.
    expect(u.match.countCells.get("c1|2026-01-02")?.value).toBe(2);
    expect(m.countCells.get("c1|2026-01-02")?.value).toBe(2);
  });
});

describe("buildOriginal, CSV", () => {
  it("keeps the upload's format and column order; only matched cells change", async () => {
    const rows = [["DATE", "NOTE", "AA"], ["2026-01-02", "keep me", "ORL"], ["2026-01-03", "", "CALL"]];
    const enc = encodeCsv(rows, { delimiter: ";", lineEnding: "\n", bom: true, encoding: "utf-8", trailingNewline: false });
    if (!enc.ok) throw new Error(enc.error);
    const read = await readScheduleFile("MD.csv", enc.bytes, DEFAULT_READ_LIMITS);
    if (!read.ok) throw new Error(read.error);
    const match = matchScheduleFile(read.sheets, ctx());
    const out = await buildOriginal({ bytes: enc.bytes, read, match, input: now(), range: RANGE, settings: settings(), now: NOW, allInitials: ctx().staff.map((s) => s.initials) });
    if (!out.ok) throw new Error(out.error);
    const back = detectCsvFormat(out.bytes);
    expect(back).toMatchObject({ delimiter: ";", lineEnding: "\n", bom: true, trailingNewline: false });
    expect(parseCsv(back.text, ";")).toEqual([["DATE", "NOTE", "AA"], ["2026-01-02", "keep me", "CALL"], ["2026-01-03", "", ""]]);
  });
});

describe("buildOriginal writes the cells the review matched (#3646)", () => {
  it("with two DATE columns, the chosen one places the rows; a manual mapping places the column", async () => {
    const rows = [["DATE", "DATE", "Dr A"], ["12-01", "2026-01-02", "ORL"], ["12-02", "2026-01-03", "CALL"]];
    const enc = encodeCsv(rows, { delimiter: ",", lineEnding: "\r\n", bom: false, encoding: "utf-8", trailingNewline: true });
    if (!enc.ok) throw new Error(enc.error);
    const read = await readScheduleFile("MD.csv", enc.bytes, DEFAULT_READ_LIMITS);
    if (!read.ok) throw new Error(read.error);
    const sheet = read.sheets[0].name;
    const match = matchScheduleFile(read.sheets, { ...ctx(), dateCols: { [sheet]: 1 }, layout: { columns: { "DR A": { kind: "staff", staffId: "a" } } } });
    const out = await buildOriginal({ bytes: enc.bytes, read, match, input: now(), range: RANGE, settings: settings(), now: NOW, allInitials: ctx().staff.map((s) => s.initials) });
    if (!out.ok) throw new Error(out.error);
    expect(parseCsv(detectCsvFormat(out.bytes).text, ",")).toEqual([["DATE", "DATE", "Dr A"], ["12-01", "2026-01-02", "CALL"], ["12-02", "2026-01-03", ""]]);
  });
});
