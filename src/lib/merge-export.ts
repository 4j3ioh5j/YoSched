/**
 * Card #611 slice 6b-1: the merged file in YoSched's own format, built from YoSched as it is now.
 * Excel: every calendar month the range touches, whole (the print spill rows included), from the
 * same builder and writer as Export year, so the layout is identical. CSV: one header row over a
 * single stable column set (each person by initials, which are unique; each special column by its
 * key), never by position; one row per selected date, written once, as an ISO date.
 * Sizes are checked before the workbook is built, and the bytes after.
 */
import { buildPrintedMonth, type ExportScheduleInput, type PrintedMonth } from "./print-month-model";
import { exportYearXlsx, XLSX_DATE_HEADER, XLSX_DAY_HEADER } from "./export-xlsx";
import { readScheduleFile, type ReadLimits } from "./merge-file-read";

export type ExportLimits = {
  maxSheets: number; maxRows: number; maxCells: number; maxBytes: number;
  /** The limits a later upload of the file meets (readLimitsFrom(settings)); the file is read back with them. */
  upload: ReadLimits;
};
export type Built = { ok: true; bytes: Uint8Array } | { ok: false; error: string };

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function monthsTouched(range: { start: string; end: string }): { year: number; month: number }[] {
  const out: { year: number; month: number }[] = [];
  let y = +range.start.slice(0, 4);
  let m = +range.start.slice(5, 7) - 1;
  const endKey = +range.end.slice(0, 4) * 12 + (+range.end.slice(5, 7) - 1);
  while (y * 12 + m <= endKey) { out.push({ year: y, month: m }); if (++m === 12) { m = 0; y++; } }
  return out;
}

/** The dates whose cells a set of whole printed months reads: the first month's first day through
 *  the day after the last month's end (its possible spill day). */
export function printedSpan(months: readonly { year: number; month: number }[]): { start: string; end: string } {
  const f = months[0];
  const l = months[months.length - 1];
  return { start: new Date(Date.UTC(f.year, f.month, 1)).toISOString().slice(0, 10), end: new Date(Date.UTC(l.year, l.month + 1, 1)).toISOString().slice(0, 10) };
}

export async function buildYoSchedXlsx(input: ExportScheduleInput, months: readonly { year: number; month: number }[], now: Date, limits: ExportLimits): Promise<Built> {
  if (months.length > limits.maxSheets) return { ok: false, error: `The exported file would have ${months.length} months; the File Import limit is ${limits.maxSheets} sheets.` };
  const printed: PrintedMonth[] = months.map((m) => buildPrintedMonth(input, m.year, m.month, now));
  let cells = 0;
  for (const p of printed) {
    const rows = p.rows.length + 1;
    if (rows > limits.maxRows) return { ok: false, error: `A month of the exported file would have ${rows} rows; the File Import limit is ${limits.maxRows}.` };
    cells += rows * (p.columns.length + 2);
  }
  if (cells > limits.maxCells) return { ok: false, error: `The exported file would have about ${cells} cells; the File Import limit is ${limits.maxCells}.` };
  const bytes = await exportYearXlsx(printed);
  if (bytes.length > limits.maxBytes) return { ok: false, error: "The exported file would be too large. Choose fewer months." };
  // The real rows (title, header, footer, strip included): the file must pass the same limits a
  // later upload of it will meet, so check it with the reader itself.
  const back = await readScheduleFile("merged.xlsx", bytes, limits.upload);
  if (!back.ok) return { ok: false, error: `The exported file would be larger than the File Import limits (${back.error}) Choose fewer months, or raise the limits in Settings.` };
  return { ok: true, bytes };
}

/** What print shows on each date of the range, by column key (a person by `staff:<initials>`,
 *  a special column by its own key), over every month's columns in first-seen order. */
export function printedTextsByDate(input: ExportScheduleInput, range: { start: string; end: string }, now: Date) {
  const keys: string[] = [];
  const labels = new Map<string, string>();
  const byDate = new Map<string, Map<string, string>>();
  const dayText = new Map<string, string>();
  for (const m of monthsTouched(range)) {
    const p = buildPrintedMonth(input, m.year, m.month, now);
    const colKeys = p.columns.map((c) => c.key ?? `staff:${c.label}`);
    colKeys.forEach((k, i) => { if (!labels.has(k)) { labels.set(k, p.columns[i].label); keys.push(k); } });
    for (const r of p.rows) {
      // Each date once: a month's own day wins over the previous month's spill row.
      if (r.iso < range.start || r.iso > range.end) continue;
      const own = r.iso.slice(0, 7) === `${m.year}-${String(m.month + 1).padStart(2, "0")}`;
      if (byDate.has(r.iso) && !own) continue;
      const vals = new Map<string, string>();
      r.cells.forEach((c, i) => vals.set(colKeys[i], c.text));
      byDate.set(r.iso, vals);
      dayText.set(r.iso, r.dayText ?? DAY_NAMES[r.dow]);
    }
  }
  return { keys, labels, byDate, dayText };
}

/** One header plus one row per date of the range, over every month's columns. */
export function buildYoSchedCsvRows(input: ExportScheduleInput, range: { start: string; end: string }, now: Date): string[][] {
  const { keys, labels, byDate, dayText } = printedTextsByDate(input, range, now);
  const out: string[][] = [[XLSX_DATE_HEADER, XLSX_DAY_HEADER, ...keys.map((k) => labels.get(k)!)]];
  for (const iso of [...byDate.keys()].sort()) {
    const vals = byDate.get(iso)!;
    out.push([iso, dayText.get(iso)!, ...keys.map((k) => vals.get(k) ?? "")]);
  }
  return out;
}
