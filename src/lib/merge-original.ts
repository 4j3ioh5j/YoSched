/**
 * Card #611 slice 6b-2a: the merged file in the upload's OWN layout. YoSched's values (as print
 * shows them) are written into exactly the cells the review matched: a person's column gets the
 * shift code; a dedicated, list or count column gets print's text for that column on that date.
 * A cell blank in the upload is filled only when the setting says "fill"; a nonblank cell always
 * gets YoSched's value (cleared when YoSched has none). Nothing else changes: Excel is patched at
 * the XML level (xlsx-patch.ts), a CSV keeps its own format, columns and other cells.
 */
import type { ExportScheduleInput } from "./print-month-model";
import { cellText, type MatchResult } from "./merge-file-match";
import { detectCsvFormat, parseCsv, readScheduleFile, type ReadResult } from "./merge-file-read";
import { printedTextsByDate } from "./merge-export";
import { patchXlsx, colLetters, type CellWrite, type CellValue } from "./xlsx-patch";
import { encodeCsv } from "./merge-csv-write";
import type { MergeSettings } from "./merge-settings";

type ReadOk = Extract<ReadResult, { ok: true }>;
export type OriginalArgs = {
  bytes: Uint8Array;
  read: ReadOk;
  match: MatchResult;
  input: ExportScheduleInput;
  range: { start: string; end: string };
  settings: MergeSettings;
  now: Date;
};

const MB = 1024 * 1024;

/** The cells to write: (sheet, row, col) → YoSched's value, by the blank-cell rule. */
export function originalWrites(a: Omit<OriginalArgs, "bytes">): { sheet: string; row: number; col: number; value: CellValue; text: string }[] {
  const code = new Map(a.input.assignments.map((x) => [`${x.staffId}|${x.date}`, x.code] as const));
  const initials = new Map(a.input.staff.map((p) => [p.id, p.initials] as const));
  const printed = printedTextsByDate(a.input, a.range, a.now).byDate;
  const out: { sheet: string; row: number; col: number; value: CellValue; text: string }[] = [];
  for (const s of a.match.sheets) {
    const raw = a.read.sheets.find((x) => x.name === s.name);
    if (!raw) continue;
    for (const { row, iso } of s.dateRows) {
      if (iso < a.range.start || iso > a.range.end) continue;
      for (const c of s.columns) {
        const t = c.target;
        if (!t || t.kind === "ignore") continue;
        let yo: string;
        if (t.kind === "staff") yo = initials.has(t.staffId) ? code.get(`${t.staffId}|${iso}`) ?? "" : "";
        else {
          const key = t.kind === "ded" ? `ded:${t.shiftTypeId}` : t.kind === "agg" ? `agg:${t.aggId}` : `count:${t.countId}`;
          yo = printed.get(iso)?.get(key) ?? "";
        }
        const file = cellText(raw.rows[row]?.[c.col]);
        if (file === "" && a.settings.exportBlankCells === "leave") continue;
        if (file === yo) continue;
        const value: CellValue = yo === "" ? { kind: "empty" } : t.kind === "count" && /^\d+(\.\d+)?$/.test(yo) ? { kind: "number", n: Number(yo) } : { kind: "text", text: yo };
        out.push({ sheet: s.name, row, col: c.col, value, text: yo });
      }
    }
  }
  return out;
}

export async function buildOriginal(a: OriginalArgs): Promise<{ ok: true; bytes: Uint8Array } | { ok: false; error: string }> {
  const writes = originalWrites(a);
  if (a.read.kind === "csv") {
    const fmt = a.read.csv;
    const grid = parseCsv(detectCsvFormat(a.bytes, { delimiter: fmt.delimiter, encoding: fmt.encoding }).text, fmt.delimiter);
    for (const w of writes) {
      const r = grid[w.row] ?? (grid[w.row] = []);
      while (r.length <= w.col) r.push("");
      r[w.col] = w.text;
    }
    return encodeCsv(grid, fmt);
  }
  const cells: CellWrite[] = writes.map((w) => ({ sheet: w.sheet, ref: `${colLetters(w.col)}${w.row + 1}`, value: w.value }));
  const patched = patchXlsx(a.bytes, cells);
  if (!patched.ok) return patched;
  // The written file must pass the limits a later upload of it will meet.
  const s = a.settings;
  const back = await readScheduleFile("merged.xlsx", patched.bytes, { maxBytes: s.maxUploadMb * 4 * MB, maxUnzippedBytes: s.maxUnzippedMb * 4 * MB, maxSheets: s.maxSheets, maxRows: s.maxRows, maxCells: s.maxCells });
  if (!back.ok) return { ok: false, error: `The merged file could not be read back (${back.error})` };
  return { ok: true, bytes: patched.bytes };
}
