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
import { buildOriginal, type OriginalWrite } from "./merge-original";
import type { RawSheet } from "./merge-file-read";
import type { MatchedSheet } from "./merge-file-match";
import { sentCellsOriginal, sentCellsYoSched, type SentCell } from "./merge-sent";
import { diffExport, type ExportPreview } from "./merge-export-diff";
import type { ReadResult } from "./merge-file-read";
import { readStamp, stampValue, writeStamp } from "./xlsx-stamp";
import { settleStamp } from "./merge-stamp";

const MB = 1024 * 1024;
export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const CSV_MIME = "text/csv";

export type ExportArgs = {
  fileName: string; bytes: Uint8Array; range: { start: string; end: string }; settings: MergeSettings;
  /** The review's own choices, so the original layout is written into the cells the user reviewed. */
  fileId?: string | null; columns?: Record<string, unknown>; dateCols?: Record<string, number>; codes?: Record<string, string>; names?: Record<string, string>;
  /** Card #1030 S2: Export's own choice; absent (an older page), Settings' outputFormat decides. */
  layout?: "original" | "yosched" | null;
  /** Card #1030 S3: a real export (the route) passes the id its record will get and who exports.
   *  An Excel file of a named file then carries it as its stamp and records every person-day it
   *  holds; any other file leaves with no stamp at all. Absent (the preview): no stamp work. */
  stampId?: string;
  user?: { id: string; name: string };
};
/** Card #611 slice 6b-2b: for a named file, the cells the downloaded file holds differently from the
 *  upload (recorded by the route as one export, "sent, not confirmed").
 *  Card #1030 S3: `stampId` set: the file carries that id as its stamp, and `cells` are EVERY
 *  person-day of the range the file holds, read back from the file itself. */
export type ExportSent = { fileId: string; layout: "yosched" | "original"; cells: SentCell[]; stampId: string | null };
/** Card #1029 S3: an Excel file in the original layout also says what it wrote where, into which cells of the
 *  upload, as the matcher placed them (the spreadsheet connector's Get list is built from it). */
export type ExportTargets = { writes: OriginalWrite[]; sheets: RawSheet[]; matched: MatchedSheet[] };
export type ExportOut = { ok: true; bytes: Uint8Array; name: string; mime: string; sent: ExportSent | null; layout: "yosched" | "original"; targets?: ExportTargets } | { ok: false; status: number; error: string };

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
  // Card #1030 S3: a stamped upload's own export is marked as saved before the snapshot (as on import).
  if (a.stampId !== undefined && a.user) await settleStamp(read, a.fileId ?? null, a.user);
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
  const sentFor = (cells: SentCell[], stampId: string | null = null): ExportSent | null => (named && a.fileId ? { fileId: a.fileId, layout: original ? "original" : "yosched", cells, stampId } : null);

  /** Card #1030 S3: what the file the person gets holds, person by person and day, read back from
   *  its bytes by the reader and matcher the next import uses. Cells whose copies disagree and
   *  texts that are no shift code are left out (nothing to agree on). */
  const snapshotOf = (back: Extract<ReadResult, { ok: true }>, bytes: Uint8Array, own: boolean): SentCell[] | null => {
    const args = { fileName: a.fileName, bytes, range: a.range, fileId: a.fileId ?? null, columns: a.columns, dateCols: a.dateCols, codes: a.codes, names: a.names, settings: a.settings };
    // YoSched's own layout is read as YoSched wrote it (as the preview reads it, review #5771).
    const used = own ? { ...args, columns: undefined, dateCols: undefined, codes: undefined, names: undefined, settings: ownLayoutReadSettings(a.settings) } : args;
    const r = computeReview(used, back.sheets, "", data, { defaults: true });
    if (!r.ok) return null;
    const out: SentCell[] = [];
    for (const [k, cell] of r.match.staffCells) {
      const [staffId, date] = k.split("|");
      if (date < a.range.start || date > a.range.end || cell.differs?.length || cell.value.kind === "unknown-code") continue;
      out.push({ staffId, date, value: cell.value.kind === "code" ? cell.value.shiftTypeId : null, baselineRevision: revisions.get(k) ?? null });
    }
    return out.sort((p, q) => (p.date === q.date ? p.staffId.localeCompare(q.staffId) : p.date.localeCompare(q.date)));
  };
  /** Card #1030 S3: an Excel file never leaves with an inherited stamp. A named file's real export
   *  carries its own (read back to prove it); one that can't be stamped goes unstamped and waits
   *  for Mark as saved, as before. The original layout is always read back under the upload limits
   *  (review #3650); YoSched's own only when stamped, under the preview's limits. */
  const finishXlsx = async (built: Uint8Array, own: boolean): Promise<{ ok: true; bytes: Uint8Array; stampId: string | null; snapshot: SentCell[] | null } | { ok: false; status: number; error: string }> => {
    if (a.stampId === undefined) return { ok: true, bytes: built, stampId: null, snapshot: null };
    const readLimits = own ? { ...readLimitsFrom(a.settings), maxBytes: a.settings.maxUploadMb * 4 * MB } : readLimitsFrom(a.settings);
    let plain = built;
    if (readStamp(built) !== null) {
      const w = writeStamp(built, null);
      if (!w.ok) return { ok: false, status: 400, error: w.error };
      plain = w.bytes;
    }
    if (named) {
      const w = writeStamp(plain, stampValue(a.stampId));
      if (w.ok) {
        const back = await readScheduleFile("export.xlsx", w.bytes, readLimits);
        if (!back.ok && !own) return { ok: false, status: 400, error: `The exported file could not be read back (${back.error})` };
        const st = back.ok && back.kind === "xlsx" ? back.stamp : null;
        if (back.ok && st && st !== "unreadable" && st.exportId === a.stampId) {
          const snapshot = snapshotOf(back, w.bytes, own);
          if (snapshot) return { ok: true, bytes: w.bytes, stampId: a.stampId, snapshot };
        }
      }
    }
    if (!own) {
      const back = await readScheduleFile("export.xlsx", plain, readLimits);
      if (!back.ok) return { ok: false, status: 400, error: `The exported file could not be read back (${back.error})` };
    }
    // Review #7436 W1: an unstamped (manual) export never leaves carrying a stamp it inherited.
    if (readStamp(plain) !== null) return { ok: false, status: 400, error: "The file carries a YoSched stamp the export could not remove. Save it again in Excel and try again." };
    return { ok: true, bytes: plain, stampId: null, snapshot: null };
  };

  if (original) {
    const built = await buildOriginal({ bytes: a.bytes, read, match: c.match, input, range: a.range, settings: a.settings, now, allInitials: c.initials, readBack: a.stampId === undefined });
    if (!built.ok) return { ok: false, status: 400, error: built.error };
    const ext = read.kind === "csv" ? "csv" : "xlsx";
    if (ext === "csv") {
      if (built.bytes.length > limits.maxBytes) return { ok: false, status: 400, error: "The exported file would be too large." };
      return { ok: true, bytes: built.bytes, name: `${base}.csv`, mime: CSV_MIME, sent: sentFor(sentCellsOriginal(built.writes, revisions)), layout: "original" };
    }
    const fin = await finishXlsx(built.bytes, false);
    if (!fin.ok) return fin;
    if (fin.bytes.length > limits.maxBytes) return { ok: false, status: 400, error: "The exported file would be too large." };
    const sent = fin.stampId ? sentFor(fin.snapshot!, fin.stampId) : sentFor(sentCellsOriginal(built.writes, revisions));
    return { ok: true, bytes: fin.bytes, name: `${base}.xlsx`, mime: XLSX_MIME, sent, layout: "original", targets: { writes: built.writes, sheets: read.sheets, matched: c.match.sheets } };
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
  const fin = await finishXlsx(built.bytes, true);
  if (!fin.ok) return fin;
  if (fin.bytes.length > limits.maxBytes) return { ok: false, status: 400, error: "The exported file would be too large. Choose fewer days." };
  return { ok: true, bytes: fin.bytes, name: `${base}.xlsx`, mime: XLSX_MIME, sent: fin.stampId ? sentFor(fin.snapshot!, fin.stampId) : yoSent(), layout: "yosched" };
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
