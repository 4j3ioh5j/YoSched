/**
 * Card #611 slices 6b-1 and 6b-2a: build the merged file for an upload, from YoSched as it is now:
 * in YoSched's own format (Excel for an Excel upload, CSV in the upload's own CSV format for a CSV),
 * or, when Settings say "the original file's layout", written into the upload itself.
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
import { computeReview, NOTHING_COMPARED, loadMergeData } from "./merge-review-run";
import { buildOriginal } from "./merge-original";
import { sentCellsOriginal, sentCellsYoSched, type SentCell } from "./merge-sent";

const MB = 1024 * 1024;
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const CSV_MIME = "text/csv";

export type ExportArgs = {
  fileName: string; bytes: Uint8Array; range: { start: string; end: string }; settings: MergeSettings;
  /** The review's own choices, so the original layout is written into the cells the user reviewed. */
  fileId?: string | null; columns?: Record<string, unknown>; dateCols?: Record<string, number>; codes?: Record<string, string>; names?: Record<string, string>;
};
/** Card #611 slice 6b-2b: for a named file, the cells the downloaded file holds differently from the
 *  upload (recorded by the route as one export, "sent, not confirmed"). */
export type ExportSent = { fileId: string; layout: "yosched" | "original"; cells: SentCell[] };
export type ExportOut = { ok: true; bytes: Uint8Array; name: string; mime: string; sent: ExportSent | null } | { ok: false; status: number; error: string };

const pad = (n: number) => String(n).padStart(2, "0");

export async function runExport(a: ExportArgs, now: Date = new Date()): Promise<ExportOut> {
  const read = await readScheduleFile(a.fileName, a.bytes, readLimitsFrom(a.settings));
  if (!read.ok) return { ok: false, status: 400, error: read.error };
  const months = monthsTouched(a.range);
  const printed = printedSpan(months);
  const span = { start: printed.start < a.range.start ? printed.start : a.range.start, end: printed.end > a.range.end ? printed.end : a.range.end };
  const original = a.settings.outputFormat === "original";
  const named = !!a.fileId;
  const { input, data } = await inReviewSnapshot(async (tx) => ({
    input: await loadExportInput(tx, span),
    // Every download is matched exactly as the review matches it (card #624: a file outside the
    // chosen dates is refused on every path); the original layout writes into those cells, and a
    // named file records what this download holds differently (slice 6b-2b).
    data: await loadMergeData(tx, { range: a.range, fileId: a.fileId ?? null }, await tx.payPeriod.findMany({ orderBy: { startDate: "asc" } }), { exportDays: a.settings.fileDays }),
  }));
  // One clock, in the Settings zone, for the file name (and, inside print, the footer and "past month").
  const w = wallClock(now, input.zone);
  const base = mergeFileName(a.settings.fileNamePattern, a.fileName, `${w.year}-${pad(w.month)}-${pad(w.day)}`);
  const limits = { maxSheets: a.settings.maxSheets, maxRows: a.settings.maxRows, maxCells: a.settings.maxCells, maxBytes: a.settings.maxUploadMb * 4 * MB, upload: readLimitsFrom(a.settings) };

  const revisions = new Map<string, string | null>((data.baselines ?? []).map((b) => [`${b.staffId}|${b.date.toISOString().slice(0, 10)}`, b.revision ?? null]));
  const c = computeReview({ fileName: a.fileName, bytes: a.bytes, range: a.range, fileId: a.fileId ?? null, columns: a.columns, dateCols: a.dateCols, codes: a.codes, names: a.names, settings: a.settings }, read.sheets, "", data, { defaults: true });
  if (!c.ok) return { ok: false, status: c.status, error: c.error };
  if (c.match.datesSeen.length === 0) return { ok: false, status: 400, error: NOTHING_COMPARED };
  const sentFor = (cells: SentCell[]): ExportSent | null => (named && a.fileId ? { fileId: a.fileId, layout: original ? "original" : "yosched", cells } : null);

  if (original) {
    const built = await buildOriginal({ bytes: a.bytes, read, match: c.match, input, range: a.range, settings: a.settings, now, allInitials: c.initials });
    if (!built.ok) return { ok: false, status: 400, error: built.error };
    if (built.bytes.length > limits.maxBytes) return { ok: false, status: 400, error: "The merged file would be too large to download." };
    const ext = read.kind === "csv" ? "csv" : "xlsx";
    return { ok: true, bytes: built.bytes, name: `${base}.${ext}`, mime: ext === "csv" ? CSV_MIME : XLSX_MIME, sent: sentFor(sentCellsOriginal(built.writes, revisions)) };
  }
  const yoSent = () => (named ? sentFor(sentCellsYoSched(input, a.range, now, c.match, revisions)) : null);
  if (read.kind === "csv") {
    const rows = buildYoSchedCsvRows(input, a.range, now);
    if (rows.length > limits.maxRows || rows.length * (rows[0]?.length ?? 0) > limits.maxCells) {
      return { ok: false, status: 400, error: "The merged file would be larger than the File merge limits. Choose fewer days." };
    }
    const enc = encodeCsv(rows, read.csv);
    if (!enc.ok) return { ok: false, status: 400, error: enc.error };
    if (enc.bytes.length > limits.maxBytes) return { ok: false, status: 400, error: "The merged file would be too large to download. Choose fewer days." };
    return { ok: true, bytes: enc.bytes, name: `${base}.csv`, mime: CSV_MIME, sent: yoSent() };
  }
  const built = await buildYoSchedXlsx(input, months, now, limits);
  if (!built.ok) return { ok: false, status: 400, error: built.error };
  return { ok: true, bytes: built.bytes, name: `${base}.xlsx`, mime: XLSX_MIME, sent: yoSent() };
}

/** RFC 6266 / 5987: a plain fallback name and the exact UTF-8 one. */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}
