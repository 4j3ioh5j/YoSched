/**
 * Card #611 slices 4 and 5: one merge review. loadMergeData reads everything a review needs
 * through the CALLER's transaction (the review's repeatable-read snapshot, or apply's write
 * transaction under its locks); computeReview is pure. Live cells are read over whole pay
 * periods (and a day either side of the range), so hours and cell rules see their full context.
 *
 * List columns are compared with who print lists in them (slice 6a); they are never merged.
 */
import { MERGE_SKIP } from "@/lib/merge-skip";
import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { getPayPeriods } from "./pay-periods-server";
import { buildAutoScheduleInput, coveringRange, type PayPeriodLike } from "./build-auto-schedule-input";
import { loadDayCaps } from "./day-cap-db";
import { readScheduleFile, type RawSheet } from "./merge-file-read";
import { findHeaders, matchScheduleFile, sheetsForRange, type ColumnTarget, type MatchResult, type SheetOutside } from "./merge-file-match";
import { diffSchedule, type DedShown, type DiffRow, type ListDiff, type StaffShown } from "./merge-file-diff";
import { rowProposalKey } from "./merge-proposal";
import { parseLayout } from "./merge-layouts";
import { effectiveColumns, FILE_COLUMNS_MAX, memoryOf, resolveDateCols, type FileMemory } from "./merge-file-columns";
import { defaultPick, importKeyFor, importsFrom, matchSettingsFrom, readLimitsFrom, type MergeSettings } from "./merge-settings";
import { chooseLayout, inReviewSnapshot, staffWithAliases } from "./merge-context";
import { hardChecks, placedValue, type HardWarning, type ReviewPick } from "./merge-review";
import { softChecks, type GridCell, type SoftWarning } from "./merge-soft-checks";
import { serverCheckFns } from "./merge-check-fns";
import { pinHardLegality } from "./scenario";
import { countColumnTotals } from "./count-columns";
import { printLayoutFrom } from "./print-layout";
import { aggregateColumnProps, printRuleProps, printStaffProps } from "./schedule-props";
import { listMembersForMonth, printedStaffIdsForMonth } from "./print-month-model";
import { readTuning } from "./scheduler-tuning";
import { resolveZone } from "./time-zone";
import { SKIP_TEXTS_MAX } from "./merge-skip";
import { settleStamp } from "./merge-stamp";

export type ReviewArgs = {
  /** Card #1030 S3: who imports (a stamped file's export is marked as saved in their name). */
  user?: { id: string; name: string };
  fileName: string;
  bytes: Uint8Array;
  range: { start: string; end: string };
  fileId: string | null;
  columns?: Record<string, unknown>;
  dateCols?: Record<string, number>;
  picks?: Record<string, ReviewPick>;
  settings: MergeSettings;
  /** Card #629 slice 2: this upload's reading of texts that are no shift code (text → shift id). */
  codes?: Record<string, string>;
  /** Card #628: this upload's picks for names in list cells (normalized text → staff id). */
  names?: Record<string, string>;
  /** Card #629: the person may edit Settings, so the window offers "Remember this name". Card #1021:
   *  and a Show remembers the file's column answers and date column. */
  mayRemember?: boolean;
};
export type ReviewResult = { ok: true; review: Record<string, unknown> } | { ok: false; status: number; error: string };
export type Warning = (HardWarning | SoftWarning) & { id: string };

const day = (d: Date) => d.toISOString().slice(0, 10);
const asDate = (s: string) => new Date(`${s}T00:00:00Z`);
export function addDays(s: string, n: number) { const d = asDate(s); d.setUTCDate(d.getUTCDate() + n); return day(d); }
export function datesIn(start: string, end: string) { const out: string[] = []; for (let d = start; d <= end; d = addDays(d, 1)) out.push(d); return out; }

/** The span of live cells a merge reads: whole pay periods around the range, and a day either side. */
export function liveSpan(range: { start: string; end: string }, payPeriods: readonly PayPeriodLike[]) {
  const pad = { start: addDays(range.start, -1), end: addDays(range.end, 1) };
  const c = coveringRange(payPeriods, pad.start, pad.end);
  // Whole calendar months too: list columns with month-scoped rules judge the whole month.
  const monthStart = `${pad.start.slice(0, 7)}-01`;
  const [ey, em] = [Number(pad.end.slice(0, 4)), Number(pad.end.slice(5, 7))];
  // One day past the month's end too: print may add that spill day (card #462), and a month's list
  // members are decided with it included.
  const monthEnd = new Date(Date.UTC(ey, em, 1)).toISOString().slice(0, 10);
  const lo = [c.effectiveStart, pad.start, monthStart].sort()[0];
  const hi = [c.effectiveEnd, pad.end, monthEnd].sort()[2];
  return { start: lo, end: hi };
}

/** The newest unconfirmed downloads a review shows (review #3659: bounded). */
export const EXPORTS_SHOWN = 20;

export async function loadMergeData(tx: Prisma.TransactionClient, a: Pick<ReviewArgs, "range" | "fileId">, payPeriods: readonly PayPeriodLike[], opts: { exportDays?: number } = {}) {
  const span = liveSpan(a.range, payPeriods);
  const [printStaff, printRules, printAggs] = await Promise.all([
    tx.staff.findMany({ select: { id: true, initials: true, employmentTypeId: true, isActive: true, ftePercentage: true, fixedHoursPerPp: true, employmentType: true } }),
    tx.printColumnRule.findMany({ orderBy: { sortOrder: "asc" } }),
    tx.printAggregateColumn.findMany({ orderBy: { sortOrder: "asc" } }),
  ]);
  const [prefs, staff, aliases, shiftTypes, aggColumns, countColumns, layouts, baselines, file, cells, codeAliases, skips] = await Promise.all([
    tx.schedulingPreferences.findFirst(),
    tx.staff.findMany({ select: { id: true, initials: true, name: true, isActive: true }, orderBy: { initials: "asc" } }),
    tx.mergeStaffAlias.findMany({ select: { staffId: true, alias: true } }),
    tx.shiftType.findMany({ select: { id: true, code: true, dedicatedColumn: true, isOffShift: true, isLeave: true } }),
    tx.printAggregateColumn.findMany({ select: { id: true, label: true } }),
    tx.countColumn.findMany({ select: { id: true, label: true, shiftTypeIds: true, sortOrder: true }, orderBy: { sortOrder: "asc" } }),
    tx.mergeLayout.findMany({ select: { id: true, name: true, headerSignature: true, columns: true } }),
    a.fileId
      ? tx.mergeBaseline.findMany({ where: { fileId: a.fileId, date: { gte: asDate(a.range.start), lte: asDate(a.range.end) } }, select: { staffId: true, date: true, value: true, revision: true } })
      : Promise.resolve([]),
    a.fileId ? tx.mergeFile.findUnique({ where: { id: a.fileId }, select: { id: true, name: true } }) : Promise.resolve(null),
    tx.assignment.findMany({
      where: { date: { gte: asDate(span.start), lte: asDate(span.end) } },
      select: { id: true, staffId: true, date: true, shiftTypeId: true, isLocked: true, source: true, autoMonth: true, autoShiftTypeId: true, notes: true, updatedBy: true, updatedAt: true },
    }),
    tx.mergeCodeAlias.findMany({ select: { shiftTypeId: true, alias: true }, orderBy: { alias: "asc" } }),
    // Card #993 P3c: texts remembered as Don't import (bounded per kind by SKIP_TEXTS_MAX).
    tx.mergeSkipText.findMany({ select: { kind: true, normalized: true }, orderBy: [{ kind: "asc" }, { normalized: "asc" }], take: 2 * SKIP_TEXTS_MAX }),
  ]);
  // Card #611 slice 6b-2b: this file's downloads not yet confirmed as saved in place of the file.
  // Card #1030 S3: a stamped export is marked as saved by importing its file, so only the others wait
  // for Mark as saved: "manual" ones and stamped ones whose automatic confirmation was undone. A
  // stamped export holds every day of its range, so its cells are never read here (review #7435):
  // the "sent" notes read only manual exports' cells.
  const exportRows = a.fileId
    ? await tx.mergeExport.findMany({
      // Bounded (review #3659): the newest few within the "merged files are kept" days, and only
      // their cells in this range.
      where: { fileId: a.fileId, confirmedAt: null, confirmMode: { in: ["manual", "stamp-undone"] }, exportedAt: { gte: new Date(Date.now() - (opts.exportDays ?? 30) * 86_400_000) } },
      orderBy: { exportedAt: "desc" },
      take: EXPORTS_SHOWN,
      select: { id: true, exportedAt: true, rangeStart: true, rangeEnd: true, layout: true, fileName: true, confirmMode: true, _count: { select: { cells: true } } },
    })
    : [];
  const manualIds = exportRows.filter((e) => e.confirmMode === "manual").map((e) => e.id);
  const sentCells = manualIds.length
    ? await tx.mergeExportCell.findMany({
      where: { exportId: { in: manualIds }, date: { gte: asDate(a.range.start), lte: asDate(a.range.end) } },
      select: { exportId: true, staffId: true, date: true, value: true },
    })
    : [];
  const cellsOf = new Map<string, { staffId: string; date: Date; value: string | null }[]>();
  for (const c of sentCells) (cellsOf.get(c.exportId) ?? cellsOf.set(c.exportId, []).get(c.exportId)!).push({ staffId: c.staffId, date: c.date, value: c.value });
  const exports = exportRows.map((e) => ({ ...e, cells: cellsOf.get(e.id) ?? [] }));
  // Card #648: this file's remembered rejections in the range (tombstones are not rejections).
  const rejections = a.fileId
    ? await tx.mergeRejection.findMany({
      where: { fileId: a.fileId, cleared: false, date: { gte: asDate(a.range.start), lte: asDate(a.range.end) } },
      select: { staffId: true, date: true, proposalKey: true },
    })
    : [];
  // Card #1021: what this file's columns and date column were answered as (bounded per file).
  const fileColumns = a.fileId
    ? await tx.mergeFileColumn.findMany({ where: { fileId: a.fileId }, select: { role: true, normalized: true, target: true }, orderBy: [{ role: "asc" }, { normalized: "asc" }], take: FILE_COLUMNS_MAX })
    : [];
  const auto = await buildAutoScheduleInput(a.range.start, a.range.end, { client: tx, payPeriods });
  const caps = await loadDayCaps(datesIn(a.range.start, a.range.end), tx);
  return { prefs, staff, aliases, shiftTypes, aggColumns, countColumns, layouts, baselines, file, cells, auto, caps, printStaff, printRules, printAggs, exports, codeAliases, rejections, skips, fileColumns };
}
export type MergeData = Awaited<ReturnType<typeof loadMergeData>>;
export type LiveRow = MergeData["cells"][number];

export type Computed =
  | { ok: false; status: number; error: string }
  | {
    ok: true;
    review: Record<string, unknown>;
    rows: DiffRow[];
    picks: Map<string, ReviewPick>;
    warnings: Map<string, Warning[]>;
    live: Map<string, LiveRow>;
    /** Cells where both sides already agree (the agreed value may move forward to them). */
    equal: { staffId: string; date: string; shiftTypeId: string | null }[];
    /** The file as matched (slice 6b-2a writes the merged file into the same cells). */
    match: MatchResult;
    /** Everyone's initials, as the match read them (the merged file's "X" check uses the same). */
    initials: string[];
    /** What this review imported and how it read the file (cards #631, #629): Apply must see the
     *  same, or values could move that nobody reviewed. */
    importKey: string;
    /** Card #648: list, dedicated and staff columns shown only (for "Show on the schedule"). */
    shown: { listDiffs: ListDiff[]; staffShown: StaffShown[]; dedShown: DedShown[] };
    /** Card #1021: what a Show of this upload remembers for its file. */
    remember: FileMemory;
  };

const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const dayWords = (iso: string) => `${MONTH_NAMES[Number(iso.slice(5, 7)) - 1].slice(0, 3)} ${Number(iso.slice(8, 10))}, ${iso.slice(0, 4)}`;
/** "Feb 1, 2027" or "Feb 1, 2027 to Mar 3, 2027". */
export function rangeWords(r: { start: string; end: string }): string {
  return r.start === r.end ? dayWords(r.start) : `${dayWords(r.start)} to ${dayWords(r.end)}`;
}
/** Card #624: Apply and the merged file refuse a review that compared no date (a sheet still
 *  waiting for its date column to be chosen). */
export const NOTHING_COMPARED = "Nothing was compared yet: choose the file's date column, then compare again.";

/** Card #624: the error for a file none of whose sheets is in the chosen dates. */
export function outsideRangeError(range: { start: string; end: string }, outside: readonly SheetOutside[]): string {
  const head = `None of this file's sheets is in the chosen dates (${rangeWords(range)}).`;
  if (outside.length === 0) return `${head} Check the dates.`;
  const keys = outside.map((o) => o.year * 12 + o.month).sort((x, y) => x - y);
  const words = (k: number) => `${MONTH_NAMES[k % 12]} ${Math.floor(k / 12)}`;
  const covers = keys[0] === keys[keys.length - 1] ? words(keys[0]) : `${words(keys[0])} to ${words(keys[keys.length - 1])}`;
  return `${head} The file covers ${covers}. Choose dates inside it, or choose the file for those dates.`;
}

/** The review, from the read file and one snapshot. `defaults` false: only the posted picks
 *  count (apply never adds a pick the user did not make). */
/** The print input for the loaded cells: list columns and "who has a column" both use it. */
function printInputFrom(snap: MergeData) {
  return {
    staff: printStaffProps(snap.printStaff as never),
    assignments: snap.cells.map((c) => ({ staffId: c.staffId, date: day(c.date), shiftTypeId: c.shiftTypeId, code: "" })),
    shiftTypes: snap.shiftTypes.map((st) => ({ id: st.id, code: st.code, isOffShift: st.isOffShift, isLeave: st.isLeave })),
    printColumnRules: printRuleProps(snap.printRules) as never,
    printAggregateColumns: aggregateColumnProps(snap.printAggs) as never,
    weekendStartDow: readTuning(snap.prefs).weekendStartDow,
    zone: resolveZone(snap.prefs?.timeZone ?? null),
  };
}

/** Card #629: who needs a column of their own on a sheet of a month: those print gives one. A
 *  month whose days (and print's spill day) are not all inside the loaded span gives null, so the
 *  matcher falls back to its older rule rather than judge a month from part of its cells. */
export function reviewExpectedFor(snap: MergeData, span: { start: string; end: string }, now: Date): (year: number, month0: number) => ReadonlySet<string> | null {
  const input = printInputFrom(snap);
  const memo = new Map<string, ReadonlySet<string> | null>();
  return (year, month0) => {
    const k = `${year}-${month0}`;
    if (!memo.has(k)) {
      const first = new Date(Date.UTC(year, month0, 1)).toISOString().slice(0, 10);
      const spill = new Date(Date.UTC(year, month0 + 1, 1)).toISOString().slice(0, 10);
      memo.set(k, first >= span.start && spill <= span.end ? printedStaffIdsForMonth(input, year, month0, now) : null);
    }
    return memo.get(k)!;
  };
}

export function computeReview(a: ReviewArgs, allSheets: readonly RawSheet[], fileHash: string, snap: MergeData, opts: { defaults: boolean; outside?: boolean }): Computed {
  const matchSettings = matchSettingsFrom(a.settings, printLayoutFrom(snap.prefs).dateColumnFormat);
  // Card #1021: a sheet with two date columns and no choice in this upload takes the one the file's
  // memory names; the upload's own choice always wins. The reply names the resolved ones.
  const stored = snap.fileColumns ?? [];
  const allHeaders = findHeaders(allSheets, matchSettings);
  const resolvedDateCols = resolveDateCols(allHeaders, stored, a.dateCols);
  const dateCols = Object.keys(resolvedDateCols).length ? { ...(a.dateCols ?? {}), ...resolvedDateCols } : a.dateCols;
  // Card #624: only the sheets that can hold a date in the range are read; a file with none says
  // so, and nothing can be compared, recorded or downloaded from it.
  const fit = sheetsForRange(allSheets, matchSettings, a.range, dateCols);
  if (fit.keep.length === 0) return { ok: false, status: 400, error: outsideRangeError(a.range, fit.outside) };
  const sheets = fit.keep;
  const headers = findHeaders(sheets, matchSettings);
  // Card #629 slice 2: a chosen code names a shift type that exists now.
  const typeIds = new Set(snap.shiftTypes.map((s) => s.id));
  if (a.codes && Object.values(a.codes).some((id) => id !== MERGE_SKIP && !typeIds.has(id))) {
    return { ok: false, status: 400, error: "A shift chosen for a code no longer exists. Choose it again, then compare again." };
  }
  // Card #628: a name picked for this upload names someone on the staff list now.
  const staffIds = new Set(snap.staff.map((s) => s.id));
  if (a.names && Object.values(a.names).some((id) => id !== MERGE_SKIP && !staffIds.has(id))) {
    return { ok: false, status: 400, error: "A person chosen for a name is no longer on the staff list. Choose again, then compare again." };
  }
  // Other codes remembered in Settings (a deleted shift type's are never used).
  const codeAliases: Record<string, string[]> = {};
  for (const x of snap.codeAliases ?? []) if (typeIds.has(x.shiftTypeId)) (codeAliases[x.shiftTypeId] ??= []).push(x.alias);
  const targets = {
    staffIds: snap.staff.map((s) => s.id),
    dedIds: snap.shiftTypes.filter((s) => s.dedicatedColumn).map((s) => s.id),
    aggIds: snap.aggColumns.map((c) => c.id),
    countIds: snap.countColumns.map((c) => c.id),
  };
  // Card #1021: per header, this upload's choice > the file's remembered answer > a matching saved
  // layout (before, any choice in the upload set the whole layout aside).
  let upload: Record<string, ColumnTarget> | null = null;
  if (a.columns) {
    const p = parseLayout({ name: "this import", headers: [], columns: a.columns, dateCol: null }, targets);
    if (!p.ok) return { ok: false, status: 400, error: p.error };
    upload = p.value.columns;
  }
  const saved = chooseLayout(headers, snap.layouts);
  const layoutInfo: Record<string, unknown> = { source: a.columns ? "chosen" : "saved", why: saved.why, id: saved.layout?.id ?? null, name: saved.layout?.name ?? null, sheets: saved.sheets ?? null };
  const merged = effectiveColumns(saved.layout ? (saved.layout.columns as Record<string, ColumnTarget>) : null, stored, upload, targets);
  const layout: { columns: Record<string, ColumnTarget> } | null = merged ? { columns: merged } : null;

  // Card #624: only people who are active, or who work in the range, are expected to have a column.
  const worksInRange = new Set(snap.cells.filter((c) => day(c.date) >= a.range.start && day(c.date) <= a.range.end).map((c) => c.staffId));
  const now = new Date();
  // The months loadMergeData always loads whole (pay periods only widen it further).
  const span = liveSpan(a.range, []);
  // Card #993 P3c: texts remembered as Don't import (an older snapshot shape has none).
  const skipOf = (kind: string) => (snap.skips ?? []).filter((x) => x.kind === kind).map((x) => x.normalized).sort();
  const skipTexts = { codes: skipOf("code"), names: skipOf("name") };
  const matchCtx: Parameters<typeof matchScheduleFile>[1] = {
    expectedFor: reviewExpectedFor(snap, span, now),
    staff: staffWithAliases(snap.staff, snap.aliases).map((s) => ({ ...s, expected: (s as { isActive?: boolean }).isActive !== false || worksInRange.has(s.id) })),
    shiftTypes: snap.shiftTypes.map((s) => ({ ...s, aliases: codeAliases[s.id] ?? [] })),
    codes: a.codes,
    names: a.names,
    skipCodes: new Set(skipTexts.codes),
    skipNames: new Set(skipTexts.names),
    aggColumns: snap.aggColumns,
    countColumns: snap.countColumns,
    settings: matchSettings,
    layout,
    dateCols,
    range: a.range,
  };
  const match = matchScheduleFile(sheets, matchCtx);
  // Card #852: the merge preview also reads the sheets left out above (all their days fall outside
  // the range), only for the rows it counts as outside; nothing else of theirs is used.
  if (opts.outside && fit.outside.length) {
    const left = new Set(fit.outside.map((o) => o.name));
    // One push per row: a spread of a large workbook's rows exceeds the argument limit (review #5821).
    for (const o of matchScheduleFile(allSheets.filter((s) => left.has(s.name)), matchCtx).outsideRows) match.outsideRows.push(o);
  }
  // A sheet still waiting for its date column to be chosen is not an error: the review shows the choice.
  if (match.datesSeen.length === 0 && !match.flags.some((f) => f.code === "ambiguous-date-column")) {
    return { ok: false, status: 400, error: `The file has no dated rows in the chosen dates (${rangeWords(a.range)}), so there is nothing to compare. Check the dates, or the file's date column.` };
  }

  const dates = datesIn(a.range.start, a.range.end);
  const live = new Map<string, LiveRow>(snap.cells.map((c) => [`${c.staffId}|${day(c.date)}`, c]));
  const inRange = (d: string) => d >= a.range.start && d <= a.range.end;
  const yosched = new Map<string, string>();
  for (const [k, c] of live) if (inRange(day(c.date))) yosched.set(k, c.shiftTypeId);
  const totals = countColumnTotals(snap.countColumns, dates, snap.staff.map((s) => s.id), (s, d) => yosched.get(`${s}|${d}`));
  const yoschedCount = new Map<string, number>();
  snap.countColumns.forEach((col, i) => { for (const d of dates) yoschedCount.set(`${col.id}|${d}`, totals[i]?.[d] ?? 0); });
  const baseline = new Map(snap.baselines.map((b) => [`${b.staffId}|${day(b.date)}`, b.value] as const));

  // List columns: who each one holds on each day, as print lists them (whole months, by id).
  const yoschedAgg = new Map<string, string[]>();
  const printInput = printInputFrom(snap);
  for (const ym of new Set(dates.map((d) => d.slice(0, 7)))) {
    const byCol = listMembersForMonth(printInput, Number(ym.slice(0, 4)), Number(ym.slice(5, 7)) - 1, now);
    for (const [aggId, byDate] of byCol) for (const [d, ids] of byDate) if (inRange(d)) yoschedAgg.set(`${aggId}|${d}`, ids);
  }
  const imports = importsFrom(a.settings);
  const diff = diffSchedule({ match, yosched, yoschedAgg, yoschedCount, baseline, imports });
  // Card #648: a difference rejected earlier is not asked again while the file proposes the SAME
  // thing (for every consumer: the window, Apply and "Show on the schedule"); any other proposal is.
  const rejectedKey = new Map((snap.rejections ?? []).map((r) => [`${r.staffId}|${day(r.date)}`, r.proposalKey] as const));
  let rejectedEarlier = 0;
  const rows = diff.rows.filter((r) => {
    const was = rejectedKey.get(`${r.staffId}|${r.date}`);
    if (was === undefined || was !== rowProposalKey(r)) return true;
    rejectedEarlier++;
    return false;
  });
  const importKey = reviewKeyFor(importKeyFor(a.settings, targets.dedIds), match);

  const picks = new Map<string, ReviewPick>();
  for (const r of rows) {
    const k = `${r.staffId}|${r.date}`;
    const posted = a.picks?.[k];
    picks.set(k, posted ?? (opts.defaults ? defaultPick(a.settings, r.class) : "ask"));
  }

  const warnings = checkRows(snap, rows, picks, live, a.settings);

  // "Sent, not confirmed": the newest unconfirmed download that holds YoSched's value here while
  // this upload shows something else (that download may not be in use yet).
  const sentByKey = new Map<string, { exportId: string; exportedAt: string; value: string | null }[]>();
  for (const e of snap.exports ?? []) {
    for (const c of e.cells) {
      const k = `${c.staffId}|${day(c.date)}`;
      (sentByKey.get(k) ?? sentByKey.set(k, []).get(k)!).push({ exportId: e.id, exportedAt: e.exportedAt.toISOString(), value: c.value });
    }
  }
  const sentNote = (r: DiffRow) => {
    const fileValue = r.file && r.file.kind === "shift" ? r.file.shiftTypeId : null;
    const hit = (sentByKey.get(`${r.staffId}|${r.date}`) ?? []).find((x) => x.value === r.yosched && x.value !== fileValue);
    return hit ? { exportId: hit.exportId, exportedAt: hit.exportedAt } : null;
  };
  const unmatched = match.sheets.flatMap((s) => s.columns.filter((c) => !c.target).map((c) => ({ sheet: s.name, col: c.col, header: c.header, reason: c.reason ?? "unknown" })));
  const review = {
    fileHash,
    fileName: a.fileName,
    range: a.range,
    file: snap.file,
    layout: layoutInfo,
    headers,
    sheets: match.sheets.map((s) => ({ name: s.name, year: s.year, month: s.month, headerRow: s.headerRow, dateCol: s.dateCol, dayCol: s.dayCol })),
    // Card #631: with staff columns not imported, a missing staff column is nothing to look at.
    flags: imports.staff ? match.flags : match.flags.filter((f) => f.code !== "staff-no-column"),
    staffWithoutColumn: imports.staff ? match.staffWithoutColumn : [],
    staffOnlyInLists: match.staffOnlyInLists,
    // Card #629: each person's other names (the "Remember" saves name the list they replace), and
    // whether this person may save them (Settings editors only).
    staffAliases: snap.aliases.reduce<Record<string, string[]>>((o, x) => ((o[x.staffId] ??= []).push(x.alias), o), {}),
    mayRemember: a.mayRemember === true,
    // Card #629 slice 2: texts no shift code matched (with each cell), and each shift type's other
    // codes (the "Remember" saves name the list they replace).
    unknownCodes: match.unknownCodes,
    unknownNames: match.unknownNames,
    // Card #640: the picked names still asked about (the window keeps only these listed).
    pickedNames: match.pickedNames,
    codeAliases,
    // Card #993 P3c: texts remembered as Don't import (the dialog names them as what it loaded when it
    // changes one), and the cells in the range not read because of Don't import.
    skipTexts,
    notImported: match.notImported,
    // Card #627: the count and list columns an unmatched header can be matched to.
    columnChoices: { counts: snap.countColumns.map((c) => ({ id: c.id, label: c.label })), lists: snap.aggColumns.map((c) => ({ id: c.id, label: c.label })) },
    unmatched,
    listColumnsCompared: true,
    // Card #624: false while a sheet waits for its date column: the window disables Apply and Download.
    compared: match.datesSeen.length > 0,
    listDiffs: diff.listDiffs,
    // Card #648: differences not asked again because they were rejected earlier for this file.
    rejectedEarlier,
    rows: rows.map((r) => {
      const k = `${r.staffId}|${r.date}`;
      const c = live.get(k);
      return { ...r, pick: picks.get(k), version: c ? c.updatedAt.toISOString() : null, locked: !!c?.isLocked, warnings: warnings.get(k) ?? [], sent: sentNote(r) };
    }),
    // Card #611 slice 6b-2b: downloads of this file not yet confirmed as saved in place of the file.
    exports: (snap.exports ?? []).map((e) => ({
      id: e.id, exportedAt: e.exportedAt.toISOString(), rangeStart: day(e.rangeStart), rangeEnd: day(e.rangeEnd), layout: e.layout, fileName: e.fileName, cells: e._count?.cells ?? e.cells.length,
      // Card #1030 S3: a stamped export whose automatic confirmation was undone (its cells are every day its file held).
      ...(e.confirmMode === "stamp-undone" ? { stamped: true } : {}),
    })),
    countDiffs: diff.countDiffs,
    // Card #631: differences in columns Settings do not import (shown only), and what was imported.
    staffShown: diff.staffShown.filter((x) => inRange(x.date)),
    dedShown: diff.dedShown.filter((x) => inRange(x.date)),
    importKey,
    // Card #1021: this server remembers a named file's column answers and date column on Show (an
    // older one omits both); the date columns it took from that memory, by sheet.
    remembersColumns: true,
    resolvedDateCols,
  };
  return { ok: true, review, rows, picks, warnings, live, equal: diff.equal.filter((e) => inRange(e.date)), match, initials: snap.staff.map((p) => p.initials), importKey,
    shown: { listDiffs: diff.listDiffs, staffShown: diff.staffShown.filter((x) => inRange(x.date)), dedShown: diff.dedShown.filter((x) => inRange(x.date)) },
    // Card #1022 W1: agreement is checked on the effective choices (the upload's + the file memory's).
    remember: memoryOf(a.columns, upload, allHeaders, dateCols) };
}

/** Cards #631 and #629: one key for what a review imported and how it read the file. It hashes the
 *  import switches and the file as matched (each sheet's columns and the value read from every staff
 *  dedicated and list cell), so any change that alters what the file says (a renamed code, another
 *  name or code remembered, a layout, the matcher settings, a chosen date column or code) changes
 *  it, without listing every input that could. */
export function reviewKeyFor(importKey: string, match: MatchResult): string {
  const h = createHash("sha256");
  const line = (v: unknown) => h.update(JSON.stringify(v) + "\n");
  line(importKey);
  for (const s of match.sheets) line(["sheet", s.name, s.dateCol, s.columns.map((c) => [c.col, c.target])]);
  const sorted = <T,>(m: ReadonlyMap<string, T>) => [...m].sort(([p], [q]) => (p < q ? -1 : p > q ? 1 : 0));
  for (const [k, c] of sorted(match.staffCells ?? new Map())) line(["staff", k, c.value, c.differs ?? null]);
  // A blank cell (no information) and one that says nobody ("X") hold the same empty lists, but the
  // review treats them differently (review #3737).
  for (const [k, c] of sorted(match.dedCells ?? new Map())) line(["ded", k, c.text.trim() === "" ? "blank" : "said", c.staffIds, c.unknown, c.differs ?? null]);
  // Card #628: list cells (OTHER) too, so a separator, a picked name or a remembered one that
  // changes only them still changes the key (review #3753).
  for (const [k, c] of sorted(match.aggCells ?? new Map())) line(["agg", k, c.text.trim() === "" ? "blank" : "said", c.staffIds, c.unknown, c.differs ?? null]);
  return `v2:${h.digest("hex")}`;
}

export async function runReview(a: ReviewArgs): Promise<ReviewResult> {
  const read = await readScheduleFile(a.fileName, a.bytes, readLimitsFrom(a.settings));
  if (!read.ok) return { ok: false, status: 400, error: read.error };
  const fileHash = createHash("sha256").update(a.bytes).digest("hex");
  // Card #1030 S3: the one write a review makes: a stamped file's own export is marked as saved,
  // before the snapshot, so this review (and every later step) compares against it.
  const stamp = a.user ? await settleStamp(read, a.fileId, a.user) : null;
  // getPayPeriods may regenerate rows in a transaction of its own: never inside the snapshot.
  const payPeriods = await getPayPeriods();
  const snap = await inReviewSnapshot((tx) => loadMergeData(tx, a, payPeriods, { exportDays: a.settings.fileDays }));
  if (a.fileId && !snap.file) return { ok: false, status: 409, error: "That file was forgotten in Settings. Choose the file again." };
  const c = computeReview(a, read.sheets, fileHash, snap, { defaults: true });
  // An unknown stamp's note says how long exports are kept (Settings › File merge).
  const said = stamp?.state === "unknown" ? { ...stamp, keptDays: a.settings.fileDays } : stamp;
  return c.ok ? { ok: true, review: { ...c.review, stamp: said } } : c;
}

/** The blocking and everyday checks of a set of picked rows, on the whole proposed schedule. */
export function checkRows(snap: MergeData, rows: readonly DiffRow[], picks: ReadonlyMap<string, ReviewPick>, live: ReadonlyMap<string, LiveRow>, settings: MergeSettings): Map<string, Warning[]> {
  const auto = snap.auto;
  const stById = new Map(auto.shiftTypes.map((s) => [s.id, s] as const));
  const staffById = new Map(auto.staff.map((s) => [s.id, s] as const));
  const isWorking = (id: string) => { const st = stById.get(id); return !!st && !st.isOffShift && !st.isLeave; };
  const isAway = (id: string) => { const st = stById.get(id); return !!st && (st.isOffShift || st.isLeave); };
  const ppRanges = auto.payPeriods.map((p) => ({ startDate: p.startDate, endDate: p.endDate }));
  const requests = auto.scheduleRequests ?? [];
  const pendingMode = auto.schedulingPreferences.pendingRequestMode ?? "off";
  const followers = new Map((auto.requiredFollowers ?? []).map((f) => [f.sourceShiftId, { followerId: f.followerShiftId, scope: f.scope }] as const));
  // Conditional availability: who depends on whom (a rule "only while X works / is off").
  const dependentsOf = new Map<string, string[]>();
  for (const p of auto.staff) {
    for (const r of p.availabilityRules ?? []) {
      if (!r.conditionStaffId || !r.conditionType) continue;
      const list = dependentsOf.get(r.conditionStaffId) ?? [];
      if (!list.includes(p.id)) list.push(p.id);
      dependentsOf.set(r.conditionStaffId, list);
    }
  }
  const codeOf = (id: string) => snap.shiftTypes.find((s) => s.id === id)?.code ?? "?";
  const initialsOf = (id: string) => snap.staff.find((s) => s.id === id)?.initials ?? "?";

  const hard = hardChecks({
    rows: rows,
    picks,
    live: new Map([...live].map(([k, c]) => [k, { shiftTypeId: c.shiftTypeId, isLocked: c.isLocked }] as const)),
    shiftCode: codeOf,
    staffInitials: initialsOf,
    legality: (staffId, shiftTypeId, date, isAssigned) => {
      const staff = staffById.get(staffId);
      const st = stById.get(shiftTypeId);
      // Someone not on the scheduling roster, or a shift the engine does not know: not checkable here.
      if (!staff || !st) return "ok";
      return pinHardLegality(staff, st, date, ppRanges, isAssigned, requests, pendingMode, isAway, auto.schedulingPreferences.requestsBeatWeekdays === true);
    },
    capOf: snap.caps.capOf,
    followers,
    hardRuleMode: settings.hardRuleMode,
    isWorking,
    isAway,
    dependents: (id) => dependentsOf.get(id) ?? [],
  });

  const changes = rows.flatMap((r) => {
    const p = placedValue(r, picks.get(`${r.staffId}|${r.date}`) ?? "ask");
    return p.change ? [{ staffId: r.staffId, date: r.date, shiftTypeId: p.shiftTypeId }] : [];
  });
  const grid = new Map<string, GridCell>([...live.values()].map((c) => [`${c.staffId}:${day(c.date)}`, { shiftTypeId: c.shiftTypeId, code: codeOf(c.shiftTypeId) }]));
  const soft = softChecks({ changes, live: grid, codeOf, hardRuleMode: settings.hardRuleMode, ...serverCheckFns(auto) });

  const warnings = new Map<string, Warning[]>();
  for (const [k, list] of hard) warnings.set(k, list.map((w) => ({ ...w, id: `${w.kind}|${k}|${w.message}` })));
  for (const [k, list] of soft) warnings.set(k, [...(warnings.get(k) ?? []), ...list]);
  return warnings;
}
