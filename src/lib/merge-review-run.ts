/**
 * Card #611 slice 4: one merge review, read only. The file is read and matched, then compared
 * with ONE repeatable-read snapshot of YoSched (the live cells with their versions, the agreed
 * values, and everything the checks need), and every row gets its starting pick and the
 * blocking and rule checks of the proposed schedule. Nothing is written.
 *
 * Not yet compared: list columns (their members come from the print model, which slice 6 builds
 * for the export); the reply says so. They are never merged in any case.
 */
import { createHash } from "node:crypto";
import { getPayPeriods } from "./pay-periods-server";
import { buildAutoScheduleInput } from "./build-auto-schedule-input";
import { loadDayCaps } from "./day-cap-db";
import { readScheduleFile } from "./merge-file-read";
import { findHeaders, matchScheduleFile, type ColumnTarget } from "./merge-file-match";
import { diffSchedule } from "./merge-file-diff";
import { parseLayout } from "./merge-layouts";
import { defaultPick, matchSettingsFrom, readLimitsFrom, type MergeSettings } from "./merge-settings";
import { chooseLayout, inReviewSnapshot, staffWithAliases } from "./merge-context";
import { hardChecks, type ReviewPick } from "./merge-review";
import { pinHardLegality } from "./scenario";
import { countColumnTotals } from "./count-columns";
import { printLayoutFrom } from "./print-layout";

export type ReviewArgs = {
  fileName: string;
  bytes: Uint8Array;
  range: { start: string; end: string };
  fileId: string | null;
  columns?: Record<string, unknown>;
  dateCols?: Record<string, number>;
  picks?: Record<string, ReviewPick>;
  settings: MergeSettings;
};
export type ReviewResult = { ok: true; review: Record<string, unknown> } | { ok: false; status: number; error: string };

const day = (d: Date) => d.toISOString().slice(0, 10);
const asDate = (s: string) => new Date(`${s}T00:00:00Z`);
function addDays(s: string, n: number) { const d = asDate(s); d.setUTCDate(d.getUTCDate() + n); return day(d); }
function datesIn(start: string, end: string) { const out: string[] = []; for (let d = start; d <= end; d = addDays(d, 1)) out.push(d); return out; }

export async function runReview(a: ReviewArgs): Promise<ReviewResult> {
  const read = await readScheduleFile(a.fileName, a.bytes, readLimitsFrom(a.settings));
  if (!read.ok) return { ok: false, status: 400, error: read.error };
  const fileHash = createHash("sha256").update(a.bytes).digest("hex");
  // getPayPeriods may regenerate rows in a transaction of its own: never inside the snapshot.
  const payPeriods = await getPayPeriods();
  const dates = datesIn(a.range.start, a.range.end);
  const padStart = addDays(a.range.start, -1);
  const padEnd = addDays(a.range.end, 1);

  const snap = await inReviewSnapshot(async (tx) => {
    const [prefs, staff, aliases, shiftTypes, aggColumns, countColumns, layouts, baselines, file, cells] = await Promise.all([
      tx.schedulingPreferences.findFirst(),
      tx.staff.findMany({ select: { id: true, initials: true, name: true }, orderBy: { initials: "asc" } }),
      tx.mergeStaffAlias.findMany({ select: { staffId: true, alias: true } }),
      tx.shiftType.findMany({ select: { id: true, code: true, dedicatedColumn: true, isOffShift: true, isLeave: true } }),
      tx.printAggregateColumn.findMany({ select: { id: true, label: true } }),
      tx.countColumn.findMany({ select: { id: true, label: true, shiftTypeIds: true, sortOrder: true }, orderBy: { sortOrder: "asc" } }),
      tx.mergeLayout.findMany({ select: { id: true, name: true, headerSignature: true, columns: true } }),
      a.fileId
        ? tx.mergeBaseline.findMany({ where: { fileId: a.fileId, date: { gte: asDate(a.range.start), lte: asDate(a.range.end) } }, select: { staffId: true, date: true, value: true } })
        : Promise.resolve([]),
      a.fileId ? tx.mergeFile.findUnique({ where: { id: a.fileId }, select: { id: true, name: true } }) : Promise.resolve(null),
      tx.assignment.findMany({
        where: { date: { gte: asDate(padStart), lte: asDate(padEnd) } },
        select: { staffId: true, date: true, shiftTypeId: true, isLocked: true, source: true, updatedAt: true },
      }),
    ]);
    const auto = await buildAutoScheduleInput(a.range.start, a.range.end, { client: tx, payPeriods });
    const caps = await loadDayCaps(dates, tx);
    return { prefs, staff, aliases, shiftTypes, aggColumns, countColumns, layouts, baselines, file, cells, auto, caps };
  });
  if (a.fileId && !snap.file) return { ok: false, status: 409, error: "That file was forgotten in Settings. Choose the file again." };

  const matchSettings = matchSettingsFrom(a.settings, printLayoutFrom(snap.prefs).dateColumnFormat);
  const headers = findHeaders(read.sheets, matchSettings);
  const targets = {
    staffIds: snap.staff.map((s) => s.id),
    dedIds: snap.shiftTypes.filter((s) => s.dedicatedColumn).map((s) => s.id),
    aggIds: snap.aggColumns.map((c) => c.id),
    countIds: snap.countColumns.map((c) => c.id),
  };
  let layout: { columns: Record<string, ColumnTarget> } | null = null;
  let layoutInfo: Record<string, unknown>;
  if (a.columns) {
    const p = parseLayout({ name: "this upload", headers: [], columns: a.columns, dateCol: null }, targets);
    if (!p.ok) return { ok: false, status: 400, error: p.error };
    layout = { columns: p.value.columns };
    layoutInfo = { source: "chosen" };
  } else {
    const c = chooseLayout(headers, snap.layouts);
    layout = c.layout ? { columns: c.layout.columns as Record<string, ColumnTarget> } : null;
    layoutInfo = { source: "saved", why: c.why, id: c.layout?.id ?? null, name: c.layout?.name ?? null, sheets: c.sheets ?? null };
  }

  const people = staffWithAliases(snap.staff, snap.aliases);
  const match = matchScheduleFile(read.sheets, {
    staff: people,
    shiftTypes: snap.shiftTypes,
    aggColumns: snap.aggColumns,
    countColumns: snap.countColumns,
    settings: matchSettings,
    layout,
    dateCols: a.dateCols,
    range: a.range,
  });

  const live = new Map<string, (typeof snap.cells)[number]>(snap.cells.map((c) => [`${c.staffId}|${day(c.date)}`, c]));
  const inRange = (d: string) => d >= a.range.start && d <= a.range.end;
  const yosched = new Map<string, string>();
  for (const [k, c] of live) if (inRange(day(c.date))) yosched.set(k, c.shiftTypeId);
  const totals = countColumnTotals(snap.countColumns, dates, snap.staff.map((s) => s.id), (s, d) => yosched.get(`${s}|${d}`));
  const yoschedCount = new Map<string, number>();
  snap.countColumns.forEach((col, i) => { for (const d of dates) yoschedCount.set(`${col.id}|${d}`, totals[i]?.[d] ?? 0); });
  const baseline = new Map(snap.baselines.map((b) => [`${b.staffId}|${day(b.date)}`, b.value] as const));

  // List columns are not compared in this slice (see the header comment): no list cells go in.
  const diff = diffSchedule({ match: { ...match, aggCells: new Map() }, yosched, yoschedAgg: new Map(), yoschedCount, baseline });

  const picks = new Map<string, ReviewPick>();
  for (const r of diff.rows) {
    const k = `${r.staffId}|${r.date}`;
    picks.set(k, a.picks?.[k] ?? defaultPick(a.settings, r.class));
  }

  const stById = new Map(snap.auto.shiftTypes.map((s) => [s.id, s] as const));
  const staffById = new Map(snap.auto.staff.map((s) => [s.id, s] as const));
  const isWorking = (id: string) => { const st = stById.get(id); return !!st && !st.isOffShift && !st.isLeave; };
  const isAway = (id: string) => { const st = stById.get(id); return !!st && (st.isOffShift || st.isLeave); };
  const ppRanges = snap.auto.payPeriods.map((p) => ({ startDate: p.startDate, endDate: p.endDate }));
  const requests = snap.auto.scheduleRequests ?? [];
  const pendingMode = snap.auto.schedulingPreferences.pendingRequestMode ?? "off";
  const followers = new Map((snap.auto.requiredFollowers ?? []).map((f) => [f.sourceShiftId, { followerId: f.followerShiftId, scope: f.scope }] as const));
  // Conditional availability: who depends on whom (a rule "only while X works / is off").
  const dependentsOf = new Map<string, string[]>();
  for (const p of snap.auto.staff) {
    for (const r of p.availabilityRules ?? []) {
      if (!r.conditionStaffId || !r.conditionType) continue;
      const list = dependentsOf.get(r.conditionStaffId) ?? [];
      if (!list.includes(p.id)) list.push(p.id);
      dependentsOf.set(r.conditionStaffId, list);
    }
  }
  const codeOf = (id: string) => snap.shiftTypes.find((s) => s.id === id)?.code ?? "?";
  const initialsOf = (id: string) => snap.staff.find((s) => s.id === id)?.initials ?? "?";

  const warnings = hardChecks({
    rows: diff.rows,
    picks,
    live: new Map([...live].map(([k, c]) => [k, { shiftTypeId: c.shiftTypeId, isLocked: c.isLocked }] as const)),
    shiftCode: codeOf,
    staffInitials: initialsOf,
    legality: (staffId, shiftTypeId, date, isAssigned) => {
      const staff = staffById.get(staffId);
      const st = stById.get(shiftTypeId);
      // Someone not on the scheduling roster, or a shift the engine does not know: not checkable here.
      if (!staff || !st) return "ok";
      return pinHardLegality(staff, st, date, ppRanges, isAssigned, requests, pendingMode, isAway);
    },
    capOf: snap.caps.capOf,
    followers,
    hardRuleMode: a.settings.hardRuleMode,
    isWorking,
    isAway,
    dependents: (id) => dependentsOf.get(id) ?? [],
  });

  const unmatched = match.sheets.flatMap((s) => s.columns.filter((c) => !c.target).map((c) => ({ sheet: s.name, col: c.col, header: c.header, reason: c.reason ?? "unknown" })));
  return {
    ok: true,
    review: {
      fileHash,
      fileName: a.fileName,
      range: a.range,
      file: snap.file,
      layout: layoutInfo,
      headers,
      sheets: match.sheets.map((s) => ({ name: s.name, year: s.year, month: s.month, headerRow: s.headerRow, dateCol: s.dateCol, dayCol: s.dayCol })),
      flags: match.flags,
      staffWithoutColumn: match.staffWithoutColumn,
      unmatched,
      listColumnsCompared: false,
      rows: diff.rows.map((r) => {
        const k = `${r.staffId}|${r.date}`;
        const c = live.get(k);
        return { ...r, pick: picks.get(k), version: c ? c.updatedAt.toISOString() : null, locked: !!c?.isLocked, warnings: warnings.get(k) ?? [] };
      }),
      countDiffs: diff.countDiffs,
      // The live cells (the range and one day either side) for the screen's everyday warnings.
      live: snap.cells.map((c) => ({ staffId: c.staffId, date: day(c.date), shiftTypeId: c.shiftTypeId, isLocked: c.isLocked })),
    },
  };
}
