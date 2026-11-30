/**
 * Card #611 slice 6b-1: build the merged file for an upload, from YoSched as it is now, in
 * YoSched's own format: Excel for an Excel upload, CSV (in the upload's own CSV format) for a CSV.
 * Read only: one repeatable-read snapshot; nothing is written, no agreed value moves, and nothing
 * here says the file was saved anywhere (that is for the user to confirm, slice 6b-2).
 */
import { readScheduleFile } from "./merge-file-read";
import { mergeFileName, readLimitsFrom, type MergeSettings } from "./merge-settings";
import { inReviewSnapshot } from "./merge-context";
import { loadExportInput } from "./export-input-db";
import { buildYoSchedCsvRows, buildYoSchedXlsx, monthsTouched, printedSpan } from "./merge-export";
import { encodeCsv } from "./merge-csv-write";
import { wallClock } from "./time-zone";

const MB = 1024 * 1024;
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const CSV_MIME = "text/csv";

export type ExportArgs = { fileName: string; bytes: Uint8Array; range: { start: string; end: string }; settings: MergeSettings };
export type ExportOut = { ok: true; bytes: Uint8Array; name: string; mime: string } | { ok: false; status: number; error: string };

const pad = (n: number) => String(n).padStart(2, "0");

export async function runExport(a: ExportArgs, now: Date = new Date()): Promise<ExportOut> {
  const read = await readScheduleFile(a.fileName, a.bytes, readLimitsFrom(a.settings));
  if (!read.ok) return { ok: false, status: 400, error: read.error };
  const months = monthsTouched(a.range);
  const printed = printedSpan(months);
  const span = { start: printed.start < a.range.start ? printed.start : a.range.start, end: printed.end > a.range.end ? printed.end : a.range.end };
  const input = await inReviewSnapshot((tx) => loadExportInput(tx, span));
  // One clock, in the Settings zone, for the file name (and, inside print, the footer and "past month").
  const w = wallClock(now, input.zone);
  const base = mergeFileName(a.settings.fileNamePattern, a.fileName, `${w.year}-${pad(w.month)}-${pad(w.day)}`);
  const limits = { maxSheets: a.settings.maxSheets, maxRows: a.settings.maxRows, maxCells: a.settings.maxCells, maxBytes: a.settings.maxUploadMb * 4 * MB };

  if (read.kind === "csv") {
    const rows = buildYoSchedCsvRows(input, a.range, now);
    if (rows.length > limits.maxRows || rows.length * (rows[0]?.length ?? 0) > limits.maxCells) {
      return { ok: false, status: 400, error: "The merged file would be larger than the File merge limits. Choose fewer days." };
    }
    const enc = encodeCsv(rows, read.csv);
    if (!enc.ok) return { ok: false, status: 400, error: enc.error };
    if (enc.bytes.length > limits.maxBytes) return { ok: false, status: 400, error: "The merged file would be too large to download. Choose fewer days." };
    return { ok: true, bytes: enc.bytes, name: `${base}.csv`, mime: CSV_MIME };
  }
  const built = await buildYoSchedXlsx(input, months, now, limits);
  if (!built.ok) return { ok: false, status: 400, error: built.error };
  return { ok: true, bytes: built.bytes, name: `${base}.xlsx`, mime: XLSX_MIME };
}

/** RFC 6266 / 5987: a plain fallback name and the exact UTF-8 one. */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
