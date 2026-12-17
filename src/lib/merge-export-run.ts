/**
 * Card #611 slices 6b-1 and 6b-2a: build the merged file for an upload, from YoSched as it is now:
 * in YoSched's own format (Excel for an Excel upload, CSV in the upload's own CSV format for a CSV),
 * or, when Settings say "the original file's layout", written into the upload itself.
 * Read only: one repeatable-read snapshot; nothing is written, no agreed value moves, and nothing
 * here says the file was saved anywhere (that is for the user to confirm, slice 6b-2).
 */
import { readScheduleFile } from "./merge-file-read";
import { mergeFileName, ownLayoutReadSettings, readLimitsFrom, type MergeSettings } from "./merge-settings";
import { inReviewSnapshot } from "./merge-context";
import { loadExportInput } from "./export-input-db";
import { buildYoSchedCsvRows, buildYoSchedXlsx, monthsTouched, printedSpan } from "./merge-export";
import { encodeCsv } from "./merge-csv-write";
import { wallClock } from "./time-zone";
import { computeReview, NOTHING_COMPARED, loadMergeData } from "./merge-review-run";
import { buildOriginal } from "./merge-original";
import { sentCellsOriginal, sentCellsYoSched, type SentCell } from "./merge-sent";
import { diffExport, type ExportPreview } from "./merge-export-diff";

const MB = 1024 * 1024;
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const CSV_MIME = "text/csv";

export type ExportArgs = {
  fileName: string; bytes: Uint8Array; range: { start: string; end: string }; settings: MergeSettings;
  /** The review's own choices, so the original layout is written into the cells the user reviewed. */
  fileId?: string | null; columns?: Record<string, unknown>; dateCols?: Record<string, number>; codes?: Record<string, string>; names?: Record<string, string>;
  /** Card #1030 S2: Export's own choice; absent (an older page), Settings' outputFormat decides. */
  layout?: "original" | "yosched" | null;
};
/** Card #611 slice 6b-2b: for a named file, the cells the downloaded file holds differently from the
 *  upload (recorded by the route as one export, "sent, not confirmed"). */
export type ExportSent = { fileId: string; layout: "yosched" | "original"; cells: SentCell[] };
export type ExportOut = { ok: true; bytes: Uint8Array; name: string; mime: string; sent: ExportSent | null; layout: "yosched" | "original" } | { ok: false; status: number; error: string };

const pad = (n: number) => String(n).padStart(2, "0");

/** What the build read, for a preview of the file it makes (card #842). */
type Built = { sheets: import("./merge-file-read").RawSheet[]; data: import("./merge-review-run").MergeData; span: { start: string; end: string } };

export async function runExport(a: ExportArgs, now: Date = new Date(), seen?: (b: Built) => void): Promise<ExportOut> {
  const read = await readScheduleFile(a.fileName, a.bytes, readLimitsFrom(a.settings));
  if (!read.ok) return { ok: false, status: 400, error: read.error };
  const months = monthsTouched(a.range);
  const printed = printedSpan(months);
  const span = { start: printed.start < a.range.start ? printed.start : a.range.start, end: printed.end > a.range.end ? printed.end : a.range.end };
  const original = (a.layout ?? a.settings.outputFormat) === "original";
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
  seen?.({ sheets: read.sheets, data, span });
  const sentFor = (cells: SentCell[]): ExportSent | null => (named && a.fileId ? { fileId: a.fileId, layout: original ? "original" : "yosched", cells } : null);

  if (original) {
    const built = await buildOriginal({ bytes: a.bytes, read, match: c.match, input, range: a.range, settings: a.settings, now, allInitials: c.initials });
    if (!built.ok) return { ok: false, status: 400, error: built.error };
    if (built.bytes.length > limits.maxBytes) return { ok: false, status: 400, error: "The exported file would be too large." };
    const ext = read.kind === "csv" ? "csv" : "xlsx";
    return { ok: true, bytes: built.bytes, name: `${base}.${ext}`, mime: ext === "csv" ? CSV_MIME : XLSX_MIME, sent: sentFor(sentCellsOriginal(built.writes, revisions)), layout: "original" };
  }
  const yoSent = () => (named ? sentFor(sentCellsYoSched(input, a.range, now, c.match, revisions)) : null);
  if (read.kind === "csv") {
    const rows = buildYoSchedCsvRows(input, a.range, now);
    if (rows.length > limits.maxRows || rows.length * (rows[0]?.length ?? 0) > limits.maxCells) {
      return { ok: false, status: 400, error: "The exported file would be larger than the File Import limits. Choose fewer days." };
    }
    const enc = encodeCsv(rows, read.csv);
    if (!enc.ok) return { ok: false, status: 400, error: enc.error };
    if (enc.bytes.length > limits.maxBytes) return { ok: false, status: 400, error: "The exported file would be too large. Choose fewer days." };
    return { ok: true, bytes: enc.bytes, name: `${base}.csv`, mime: CSV_MIME, sent: yoSent(), layout: "yosched" };
  }
  const built = await buildYoSchedXlsx(input, months, now, limits);
  if (!built.ok) return { ok: false, status: 400, error: built.error };
  return { ok: true, bytes: built.bytes, name: `${base}.xlsx`, mime: XLSX_MIME, sent: yoSent(), layout: "yosched" };
}

/** RFC 6266 / 5987: a plain fallback name and the exact UTF-8 one. */
export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/** Card #842: what "Download the merged file" would change in the upload, read from the file the
 *  download builds (every step a download takes, its refusals included), compared with the upload
 *  over the whole printed span (review #5762). Nothing is recorded. */
export async function previewExport(a: ExportArgs, now: Date = new Date()): Promise<{ ok: true; preview: ExportPreview } | { ok: false; status: number; error: string }> {
  let built: Built | null = null;
  const r = await runExport(a, now, (b) => { built = b; });
  if (!r.ok) return r;
  const b = built as Built | null;
  if (!b) return { ok: false, status: 500, error: "The exported file could not be compared." };
  const original = r.layout === "original";
  // The download is always the upload's own kind (a CSV for a CSV, Excel for Excel); read under the
  // upload's name, a CSV's one sheet keeps the upload's sheet name, so the files compare place by place.
  const out = await readScheduleFile(a.fileName, r.bytes, { ...readLimitsFrom(a.settings), maxBytes: a.settings.maxUploadMb * 4 * MB });
  if (!out.ok) return { ok: false, status: 500, error: "The exported file could not be read back to compare it." };
  // Both files are matched over the whole span the download prints (whole months, spill days).
  const args = { fileName: a.fileName, bytes: a.bytes, range: b.span, fileId: a.fileId ?? null, columns: a.columns, dateCols: a.dateCols, codes: a.codes, names: a.names, settings: a.settings };
  const up = computeReview(args, b.sheets, "", b.data, { defaults: true, outside: true });
  // YoSched's own layout is read as YoSched wrote it: its own columns, headers and names, never the
  // choices and settings that read the department's file (review #5771).
  const own = original ? args : { ...args, columns: undefined, dateCols: undefined, codes: undefined, names: undefined, settings: ownLayoutReadSettings(a.settings) };
  const down = computeReview({ ...own, bytes: r.bytes }, out.sheets, "", b.data, { defaults: true });
  if (!up.ok || !down.ok) return { ok: false, status: 500, error: "The exported file could not be compared." };
  return { ok: true, preview: diffExport({ layout: original ? "original" : "yosched", upload: b.sheets, output: out.sheets, uploadMatch: up.match, outputMatch: down.match, limit: a.settings.maxCells }) };
}
