/**
 * Card #611 slice 6b-2a: the merged file in the upload's OWN layout. YoSched's values (as print
 * shows them) are written into exactly the cells the review matched: a person's column gets the
 * shift code; a dedicated column gets print's text for that column on that date. List and count
 * columns are worked out by YoSched: the review shows where they differ, but they are never written
 * (card #627), nor is a column Settings do not import (card #631). An off code ("X") in a dedicated cell where YoSched has nobody is kept.
 * A cell blank in the upload is filled only when the setting says "fill"; a nonblank cell always
 * gets YoSched's value (cleared when YoSched has none). Nothing else changes: Excel is patched at
 * the XML level (xlsx-patch.ts), a CSV keeps its own format, columns and other cells.
 */
import type { ExportScheduleInput } from "./print-month-model";
import { cellText, isNobodyText, type MatchResult } from "./merge-file-match";
import { detectCsvFormat, parseCsv, readScheduleFile, type ReadResult } from "./merge-file-read";
import { printedTextsByDate } from "./merge-export";
import { patchXlsx, colLetters, type CellWrite, type CellValue } from "./xlsx-patch";
import { encodeCsv } from "./merge-csv-write";
import { readLimitsFrom, type MergeSettings } from "./merge-settings";

type ReadOk = Extract<ReadResult, { ok: true }>;
export type OriginalArgs = {
  bytes: Uint8Array;
  read: ReadOk;
  match: MatchResult;
  input: ExportScheduleInput;
  range: { start: string; end: string };
  settings: MergeSettings;
  now: Date;
  /** Everyone's initials, as the matcher had them (review #3695): the export roster leaves some
   *  out, and an "X" that is someone's initials is that person, not nobody. */
  allInitials: readonly string[];
  /** Read the written workbook back here (default). Card #1030 S3: a real export reads back the
   *  final, stamped bytes instead (merge-export-run.ts), so this one is skipped. */
  readBack?: boolean;
};


/** The cells to write: (sheet, row, col) → YoSched's value, by the blank-cell rule. */
export type OriginalWrite = {
  sheet: string; row: number; col: number; value: CellValue; text: string;
  /** For a person's column: who, which day, and the shift written (null = left empty). */
  staffId: string | null; date: string; shiftTypeId: string | null;
};
export function originalWrites(a: Omit<OriginalArgs, "bytes">): OriginalWrite[] {
  const code = new Map(a.input.assignments.map((x) => [`${x.staffId}|${x.date}`, x.code] as const));
  const shiftId = new Map(a.input.assignments.map((x) => [`${x.staffId}|${x.date}`, x.shiftTypeId] as const));
  const initials = new Map(a.input.staff.map((p) => [p.id, p.initials] as const));
  const printed = printedTextsByDate(a.input, a.range, a.now).byDate;
  const out: OriginalWrite[] = [];
  for (const s of a.match.sheets) {
    const raw = a.read.sheets.find((x) => x.name === s.name);
    if (!raw) continue;
    for (const { row, iso } of s.dateRows) {
      if (iso < a.range.start || iso > a.range.end) continue;
      for (const c of s.columns) {
        const t = c.target;
        if (!t || t.kind === "ignore" || t.kind === "agg" || t.kind === "count") continue;
        // Card #631: a column Settings do not import is left as it is in the file.
        if (t.kind === "staff" ? !a.settings.importStaffColumns : a.settings.skipDedicatedIds.includes(t.shiftTypeId)) continue;
        let yo: string;
        if (t.kind === "staff") yo = initials.has(t.staffId) ? code.get(`${t.staffId}|${iso}`) ?? "" : "";
        else {
          yo = printed.get(iso)?.get(`ded:${t.shiftTypeId}`) ?? "";
        }
        const file = cellText(raw.rows[row]?.[c.col]);
        if (t.kind === "ded" && yo === "" && isNobodyText(file, a.input.shiftTypes, a.allInitials)) continue;
        if (file === "" && a.settings.exportBlankCells === "leave") continue;
        if (file === yo) continue;
        const value: CellValue = yo === "" ? { kind: "empty" } : { kind: "text", text: yo };
        const person = t.kind === "staff" ? t.staffId : null;
        out.push({ sheet: s.name, row, col: c.col, value, text: yo, staffId: person, date: iso, shiftTypeId: person && yo !== "" ? shiftId.get(`${person}|${iso}`) ?? null : null });
      }
    }
  }
  return out;
}

export async function buildOriginal(a: OriginalArgs): Promise<{ ok: true; bytes: Uint8Array; writes: OriginalWrite[] } | { ok: false; error: string }> {
  const writes = originalWrites(a);
  if (a.read.kind === "csv") {
    const fmt = a.read.csv;
    const grid = parseCsv(detectCsvFormat(a.bytes, { delimiter: fmt.delimiter, encoding: fmt.encoding }).text, fmt.delimiter);
    for (const w of writes) {
      const r = grid[w.row] ?? (grid[w.row] = []);
      while (r.length <= w.col) r.push("");
      r[w.col] = w.text;
    }
    const enc = encodeCsv(grid, fmt);
    return enc.ok ? { ok: true, bytes: enc.bytes, writes } : enc;
  }
  const cells: CellWrite[] = writes.map((w) => ({ sheet: w.sheet, ref: `${colLetters(w.col)}${w.row + 1}`, value: w.value }));
  const patched = patchXlsx(a.bytes, cells);
  if (!patched.ok) return patched;
  // The written file must pass exactly the limits a later upload of it will meet (review #3650).
  if (a.readBack === false) return { ok: true, bytes: patched.bytes, writes };
  const back = await readScheduleFile("merged.xlsx", patched.bytes, readLimitsFrom(a.settings));
  if (!back.ok) return { ok: false, error: `The exported file could not be read back (${back.error})` };
  return { ok: true, bytes: patched.bytes, writes };
}
