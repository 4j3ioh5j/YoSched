"use client";

import { useTimeZone } from "@/app/time-zone-provider";
import { useZonedToday } from "@/app/use-zoned-today";
import { formatClock, zonedCalendarDate } from "@/lib/time-zone";
import { columnHoverText } from "@/lib/column-hover";
import { isWeekendDow } from "@/lib/scheduler-tuning";
import { undoOrder } from "@/lib/request-undo-ops";
import { runRequestStatusBatch, type BatchResult } from "@/lib/request-batch";
import { requestBarModel, requestBarShown, wholeDecisionText } from "@/lib/request-bar";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ShiftPicker } from "./shift-picker";
import { checkCellWarnings, checkDayStaffing, checkStaffPPHours, type Warning } from "@/lib/constraints";
import { splitGroupWarnings, type HolidayGroup } from "@/lib/holiday-rules";
import { staffPpTarget, ppDiffCell } from "@/lib/fte";
import { buildAlerts, buildPPHoursAlerts, buildRequestAlerts, buildAlertSections, groupAlertsByDate, countCellTip, ALERT_CATEGORIES, type PPHoursEntry, type RequestAlertEntry } from "@/lib/alerts";
import { fairnessColor, fairnessLabel } from "@/lib/fairness";
import { type FollowRuleRow, buildFollowRuleMap } from "@/lib/follow-rules";
import { applyScenario, applyScenarioExpanding, cellsToCommitOnAccept, freesForScopeWithExplicit, type ScenarioOutcome, type ScenarioPin, type ScenarioFree, type ScenarioPinRejection } from "@/lib/scenario";
import { LIVE_SCOPES, LIVE_SCOPE_LABELS, LIVE_SCOPE_HINTS, DEFAULT_LIVE_SCOPE, type LiveScope } from "@/lib/live-scope";
import { rowPrintShade, screenHolidayTint, DEFAULT_DAY_SHADING, type DayShading } from "@/lib/day-shading";
import { type AutoScheduleInput, DEFAULT_FACTOR_ORDER } from "@/lib/auto-scheduler";
import { FACTORS_HEADER } from "@/lib/autogen-factor-order";
import { liveBundleProblem } from "@/lib/live-bundle";
import { formatDate, formatDateCompact, formatDateWithWeekday, calendarMonthBounds, type DateFormatKey, DEFAULT_DATE_FORMAT } from "@/lib/date-format";
import { unsavedPrintWarning } from "@/lib/print-stamp";
import { autoVersionComment, type AutoVersionMode, type YearMonth } from "@/lib/auto-version";
import { exclusive, postEnsure, prepareYearExport, runPrintFlow, type VersionMeta } from "@/lib/auto-version-flow";
import { buildUdWidthSnapshot, saveUdWidthSnapshot } from "@/lib/ud-width-snapshot";
import { DEFAULT_PRINT_LAYOUT, renderPrintTemplate, footerLine, printFontStack, printRowHeightIn, printPageStyle, autoColNeedCh, printNeedPx, printReservedIn, printUdWidthsIn, udScreenSizing, udScreenEqualPx, PRINT_COL_IN, type UdPrintCol, formatDateColumn, formatDayColumn, ppLabelText, type PrintLayout, type PrintBlock, type PrintTemplateContext } from "@/lib/print-layout";
import { isPastMonth, visibleStaffForMonth } from "@/lib/schedule-visibility";
import { pruneHiddenFocus } from "@/lib/grid-hidden-focus";
import { staffCellLines, extraCellLines, PP_ROW_LINES, DATE_CELL_LINES } from "@/lib/grid-lines";
import { monthGridDates } from "@/lib/grid-dates";
import { payPeriodLabel, periodLengthOf } from "@/lib/pay-periods";
import { dedicatedColumnInitials } from "@/lib/dedicated-columns";
import { countColumnTotals } from "@/lib/count-columns";
import { printExtraDate } from "@/lib/print-weekend";
import { selectionToTsv, parseClipboardGrid, resolvePaste, pasteSummary, dedicatedSelectionTsv, resolveDedicatedPaste, dedicatedPasteSummary, cutPlan, manualCellKeys } from "@/lib/grid-clipboard";
import { resolveInitials } from "@/lib/dedicated-column-entry";
import { dayCapViolations, type DayCapCell } from "@/lib/max-per-day";
import { buildDayCapLookup, dayKeyLabel, dayKeyOf } from "@/lib/day-cap";
import { rejectionError, dayFullPopoverText, type RejectionError } from "@/lib/rejection-error";
import { classifyRequestRefusal, requestFailureText, requestFlaggedText, type RequestRefusal } from "@/lib/request-refusal";
import { type PrintRule } from "@/lib/print-column-visibility";
import { type AggregateColumn } from "@/lib/print-aggregate-columns";
import { computePrintColumns, type ExportScheduleInput } from "@/lib/print-month-model"; // card #299: shared with the year export
import { buildMonthPdf, createPdfPrinter, browserPdfPrintEnv, withPrintedVersion } from "@/lib/print-month-pdf";
import { fetchPdfFonts } from "@/lib/export-year-files";
import { orderSpecialColumns } from "@/lib/special-columns";
import { requestsForStaffDate, describeRequest, buildRequestPayloads, groupCellsIntoTargets, keysToRequestIntent, summarizeCellRequests, type ScheduleRequestData, type PickerMarks, type RequestCategory, type RequestKind, type RequestStrength, type RequestStatus } from "@/lib/schedule-requests";
import { hashSnapshot, dateInMonth, type SnapshotChange, type ChangeSummary } from "@/lib/versions";

// A schedule request as delivered to the grid (pure-module shape + display stamp).
// source/notes are carried (beyond ScheduleRequestData) so a deleted request can
// be restored verbatim on undo; autoApproved/approvedBy are re-derived by /restore.
// flaggedReason (card #67): a pending request whose approval could not be honoured
// without breaking a hard rule carries the server's plain sentence ("needs resolving").
type GridRequest = ScheduleRequestData & { receivedAt: string; source: string; notes: string | null; offStrategyOrder: string[]; approvedAt?: string | null; approvedByName?: string | null; flaggedReason?: string | null };

// Everything /api/requests/[id]/restore needs to recreate a request verbatim
// under its original id — captured when a request is created/deleted so undo &
// redo can replay it id-stably.
type RequestSnapshot = {
  id: string;
  staffId: string;
  startDate: string;
  endDate: string;
  kind: RequestKind;
  shiftTypeIds: string[];
  leaveShiftTypeId: string | null;
  strength: RequestStrength;
  status: RequestStatus;
  source: string;
  notes: string | null;
  offStrategyOrder: string[];
  receivedAt: string;
  autoApproved?: boolean;
  approvedAt?: string | null;
  approvedBy?: string | null;
};

// Box/letter colors per request category (static classes for Tailwind).
const REQ_CAT_CLASSES: Record<RequestCategory | "mixed", { ring: string; ringFaint: string; text: string; bg: string }> = {
  leave: { ring: "ring-amber-400", ringFaint: "ring-amber-400/40", text: "text-amber-300", bg: "bg-amber-900/15" },
  restricted: { ring: "ring-rose-400", ringFaint: "ring-rose-400/40", text: "text-rose-300", bg: "bg-rose-900/15" },
  want: { ring: "ring-emerald-400", ringFaint: "ring-emerald-400/40", text: "text-emerald-300", bg: "bg-emerald-900/15" },
  off: { ring: "ring-sky-400", ringFaint: "ring-sky-400/40", text: "text-sky-300", bg: "bg-sky-900/15" },
  mixed: { ring: "ring-violet-400", ringFaint: "ring-violet-400/40", text: "text-violet-300", bg: "bg-violet-900/15" },
};

// RQ overlay filter: show every request, or just one approval state. "denied" maps
// to the declined status; "pending" is anything still awaiting a decision.
const REQUEST_FILTERS: { value: RequestFilter; label: string; short: string }[] = [
  { value: "all", label: "All requests", short: "All" },
  { value: "approved", label: "Approved only", short: "Appr" },
  { value: "pending", label: "Pending only", short: "Pend" },
  { value: "denied", label: "Denied only", short: "Den" },
];
const REQUEST_FILTER_STATUSES: Record<RequestFilter, RequestStatus[]> = {
  all: ["pending", "approved", "declined"],
  approved: ["approved"],
  pending: ["pending"],
  denied: ["declined"],
};

// EVERY request status — the cell tooltip surfaces all of them regardless of the
// RQ visibility toggle or the status filter (which only shape the on-grid pills).
// Card #1018 L4: the FM bar has no scope line (mockup); Approve's and Reject's titles say it instead.
const FM_SCOPE_HINT = " They act on the columns shown: hidden columns are not included.";
const ALL_REQUEST_STATUSES: RequestStatus[] = ["pending", "approved", "declined", "withdrawn", "fulfilled"];
const isRequestStatus = (v: unknown): v is RequestStatus => typeof v === "string" && (ALL_REQUEST_STATUSES as string[]).includes(v);
import { useEscape } from "@/lib/use-escape";
import { buttonClass } from "@/components/ui/button";
import { gridModalOpen, keysStayOut } from "@/lib/grid-modal-guard";
import { ExportDialog } from "./export-dialog";
import { scopeLabel, scopeMonths, type ExportScope } from "@/lib/export-scope";
import { MergeFileDialog } from "./merge-file-dialog";
import MergePairingsDialog from "./merge-pairings-dialog";
import { MergeHistoryDialog, undoneOnPage } from "./merge-history";
import { ConnectorDialog } from "./connector-dialog";
import { MergeListPanel } from "./merge-list-panel";
import { FmMoreMenu } from "./fm-more-menu";
import { listRows, NEEDS_CHOICE_RULE, rowAction } from "@/lib/file-merge-list";
import { browserExportEnv, downloadNameOf, startDownloads, type ExportOutcome } from "@/lib/save-export";
import type { ExportPreview } from "@/lib/merge-export-diff";
import { changesWord, outboundMarks, previewAnswerApplies, previewSummary } from "@/lib/merge-preview-text";
import { fileChangeMarks, type FileMark, type PendingView } from "@/lib/file-change-marks";
import { pendingMonthCount, autoOnDecision, fileBarModel, barActions, barOnlyDone, badgeText, filesText, monthLabel, type BarRead } from "@/lib/file-merge-bar";
import { ScheduleApprovalBar } from "./schedule-approval-bar";
import { decidedText, planFileDecisions, targetCells } from "@/lib/file-change-decide";
import { barModeOf, monthParam, monthToRestore, plusBangTarget, requestsBeyondCells, type BarMode } from "@/lib/approval-bar";
import { jumpStep, planJump, type PendingJump } from "@/lib/file-change-jump";
import type { FirstChange } from "@/lib/merge-show-now";
import { pendingNotImported, stagedMergeNote } from "@/lib/merge-skip";
import { ConfirmGate, type ConfirmAsk } from "@/lib/confirm-gate";
import { ConfirmDialog } from "./confirm-dialog";
import { sendFileBatches, type SendDeps } from "@/lib/file-change-send";
import { panelModel, panelOpens, type PanelAction } from "@/lib/file-change-panel";
import { placeFileChanges } from "@/lib/file-change-places";
import { FileChangePanelDialog, FileChangeGroupDialog } from "./file-change-panel-dialog";
import { exportYearChoices } from "@/lib/export-filename";
import { BASE_PATH } from "@/lib/base-path";
import { schedGet, schedSet } from "@/lib/sched-storage";
import { readShowRequests, readRequestFilter, readShowPPRows, SHOW_REQUESTS_FIRST, REQUEST_FILTER_FIRST, SHOW_PP_ROWS_FIRST, type RequestFilter } from "./grid-stored-toggles";

type AvailabilityRuleData = {
  type: string;
  strength: string;
  conditionStaffId?: string | null;
  // WHEN columns — sole recurrence representation (slice 7). checkCellWarnings
  // reads these via ruleToWhen for the non-working-day check.
  whenKind?: string | null;
  whenDays?: number[] | null;
  whenPpWeek?: number | null;
  whenOrds?: number[] | null;
  whenCycleUnit?: string | null;
  whenCycleN?: number | null;
  whenCycleOffset?: number | null;
};

type Staff = {
  id: string;
  initials: string;
  name: string;
  /** Card #71: null when the employment type has no FTE % (resolved server-side by src/lib/fte.ts). */
  ftePercentage: number | null;
  /** Card #71: fixed hours per pay period, or null. */
  fixedHoursPerPp: number | null;
  employmentTypeId: string;
  employmentTypeName: string;
  availabilityRules: AvailabilityRuleData[];
  isAutoScheduled: boolean;
  isActive: boolean;
};

type AssignmentData = {
  id: string;
  staffId: string;
  date: string;
  shiftTypeId: string;
  isLocked: boolean;
  code: string;
  color: string;
  source?: string;
  autoMonth?: string | null;
  // ShiftType.id the auto run originally placed, when a manual edit later
  // overwrote an auto cell — drives the "Auto → Manual (was X)" tooltip badge.
  autoShiftTypeId?: string | null;
  // Resolved NAME of the last editor (schedule:edit viewers only) + when —
  // drives the tooltip's "changed by X". Null for plain viewers / unattributed.
  updatedByName?: string | null;
  updatedAt?: string | null;
};

type ShiftType = {
  id: string;
  code: string;
  name: string;
  color: string;
  category: string;
  isLeave: boolean;
  isOffShift: boolean;
  ignoresWorkingDays: boolean;
  defaultHours: number; // weekday hours
  defaultHoursWeekend: number; // 0 = does not accrue weekend hours
  defaultHoursHoliday: number; // 0 = does not accrue holiday hours; holiday wins over weekend
  countsTowardFte: boolean;
  hotkey?: string | null;
  dedicatedColumn?: boolean;
  boldOnSchedule?: boolean;
  printBackgroundColor?: string | null;
};

type PayPeriod = {
  startDate: string;
  endDate: string;
  targetHours: number;
};

type Holiday = {
  date: string;
  name: string;
};

type StaffOverride = {
  staffId: string;
  shiftTypeId: string;
  durationHrs: number;
  // Day-type-aware overrides; null/undefined falls back to durationHrs.
  durationHrsWeekday?: number | null;
  durationHrsWeekend?: number | null;
  durationHrsHoliday?: number | null;
};

type StaffingMin = {
  role: string;
  dayType: string;
  minimumCount: number;
};

type StaffingReq = {
  shiftTypeId: string;
  dayKey: string;
  minCount: number;
  // Most staff on the shift that day (Staffing Rules "Max"); null = no limit. Enforced
  // on manual edits via dayCapOf so e.g. only one ORC/ORL/ICU lands per day.
  maxCount?: number | null;
};

type FairnessDeviation = {
  desirability: number;
  holidayWork: number;
  overall: number;
};

type FairnessMetrics = {
  staffId: string;
  initials: string;
  desirabilityScore: number;
  undesirableShiftCount: number;
  desirableShiftCount: number;
  holidayWorkCount: number;
  totalWorkDays: number;
  totalLeaveDays: number;
  shiftCounts: Record<string, number>;
};

type FairnessEntry = {
  metrics: FairnessMetrics;
  deviation: FairnessDeviation;
  displayDeviation: FairnessDeviation;
};

type Props = {
  canEdit?: boolean;
  // Live mode needs the engine input bundle, which requires schedule:auto AND
  // requests:view (it serves raw request/availability data). Gate the entry point
  // on the real permission so a schedule:edit-only group never sees a button that
  // only 403s.
  canLive?: boolean;
  // Clear Auto is a pure schedule:auto operation (DELETE only needs schedule:auto),
  // so it's gated on this — independent of canEdit (schedule:edit) and canLive
  // (which also needs requests:view). Matches the server permission exactly.
  canAuto?: boolean;
  // Shows the "Full user manual" link in the Help modal. Gated on the separate
  // manual:view permission (granted to level-1+ groups by default), and the link
  // targets the permission-checked /manual route, so the button never 403s.
  canViewManual?: boolean;
  staff: Staff[];
  assignments: AssignmentData[];
  shiftTypes: ShiftType[];
  payPeriods: PayPeriod[];
  holidays: Holiday[];
  /** Card #210: holiday-rule groups (built on the server from the Settings rules); optional for older pages. */
  holidayRuleGroups?: HolidayGroup[];
  staffOverrides: StaffOverride[];
  staffingMins?: StaffingMin[]; // card #208: ignored (hidden minimums no longer warn); kept optional for older pages
  staffingReqs: StaffingReq[];
  fairnessData?: Record<string, FairnessEntry>;
  fairnessAverages?: {
    desirabilityScore: number;
    holidayWorkCount: number;
    perShift: Record<string, number>;
  };
  /** Card #222: the shifts Equity Factors track, in Settings order (the hover's shift lines). */
  equityShiftCodes?: string[];
  followRules?: FollowRuleRow[];
  countColumns?: { id?: string; label: string; shiftTypeIds: string[] }[];
  /** Card #300: admin-set order of the special columns ("agg:<id>" | "ded:<id>" | "count:<id>"); null = built-in. */
  specialColumnOrder?: string[] | null;
  printColumnRules?: PrintRule[];
  printAggregateColumns?: AggregateColumn[];
  dateFormat?: string;
  defaultLiveScope?: LiveScope; // dept default scope for auto-generate edits (#248)
  dayShading?: DayShading; // card #209: weekend/holiday shading colours from Settings (null = off)
  /** Card #301: header/footer templates, table font, DATE/DAY columns, PP labels (Settings). */
  printLayout?: PrintLayout;
  /** Card #299: year export file name template ({YEAR}); null = the built-in default. */
  exportFileName?: string | null;
  /** Card #655: month and range export file name templates; null = the built-in defaults. */
  exportFileNameMonth?: string | null;
  exportFileNameRange?: string | null;
  autoVersionMode?: AutoVersionMode; // card #312
  weekendStartDow: number; // card #215: the weekend's first day from Settings (0 = Sunday … 6 = Saturday)
  currentVersions?: CurrentVersionMeta[];
  scheduleRequests?: GridRequest[];
  mutedAlertKeys?: string[]; // alert keys muted by any login (shared, single-tenant)
  initialMonth?: { year: number; month: number } | null; // card #841: the page address's ?month
};

// The current (last saved/restored) version for a calendar month. snapshotHash
// lets the grid detect whether the live month has drifted since that save.
type CurrentVersionMeta = {
  year: number;
  month: number;
  versionNumber: number;
  comment: string | null;
  snapshotHash: string;
  savedAt: string; // ISO
};

// A version row as returned by GET /api/versions (metadata only).
type VersionRow = {
  id: string;
  year: number;
  month: number;
  versionNumber: number;
  comment: string | null;
  isCurrent: boolean;
  isAutoBackup: boolean;
  snapshotHash: string;
  createdAt: string;
};

// Response of GET /api/versions/[id]/changes — the diff vs the previous version.
type ChangesResponse = {
  previousVersionNumber: number | null;
  summary: ChangeSummary;
  changes: SnapshotChange[];
};

type PickerState = {
  staffId: string;
  date: string;
  x: number;
  y: number;
} | null;

// Hover marker for the staff header and the date: a light-blue outline drawn
// inside the cell, so it never reads as the solid-blue selection.
const HOVER_OUTLINE: React.CSSProperties = { boxShadow: "inset 0 0 0 2px #60a5fa" };
// Card #305: split DATE + DAY hover as ONE box: the date cell draws the left, top and
// bottom edges, the day cell the right, top and bottom, so no bar runs between them.
const HOVER_OUTLINE_DATE: React.CSSProperties = { boxShadow: "inset 2px 0 0 #60a5fa, inset 0 2px 0 #60a5fa, inset 0 -2px 0 #60a5fa" };
const HOVER_OUTLINE_DAY: React.CSSProperties = { boxShadow: "inset -2px 0 0 #60a5fa, inset 0 2px 0 #60a5fa, inset 0 -2px 0 #60a5fa" };

const DAY_NAMES = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_NAMES = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

function toDateStr(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseDate(s: string): Date {
  return new Date(s + "T12:00:00");
}


/** Card #301: a header/footer block's size, weight and alignment as inline print styles. */
function printBlockStyle(b: PrintBlock): React.CSSProperties {
  return { fontSize: `${b.size}pt`, fontWeight: b.bold ? 700 : 400, textAlign: b.align };
}

/** Width of the print-only PP# strip right of the grid (card #301); the footer line stops
 *  short of it by the same amount (card #310). */
const PP_LABEL_W = (on: boolean) => (on ? `${PRINT_COL_IN.ppLabel}in` : "0px");

/** On-screen widths of the split DATE / DAY columns (px). */
const DATE_COL_W = 48; // cards #305/#306: date + day = 88px, as the old single column
const dayColW = (fmt: PrintLayout["dayColumnFormat"]) => (fmt === "Dddd" ? 80 : 40);

function formatDateLabel(dateStr: string, dateFormat: DateFormatKey = DEFAULT_DATE_FORMAT): { day: string; date: string; dow: number; dayNum: number; month: number } {
  const d = parseDate(dateStr);
  const dow = d.getDay();
  return {
    day: DAY_NAMES[dow],
    date: formatDateCompact(d, dateFormat),
    dow,
    dayNum: d.getDate(),
    month: d.getMonth(),
  };
}

function findPayPeriod(dateStr: string, payPeriods: PayPeriod[]): PayPeriod | null {
  for (const pp of payPeriods) {
    if (dateStr >= pp.startDate && dateStr <= pp.endDate) return pp;
  }
  return null;
}

type RowItem =
  | { type: "date"; date: string; isNewPP: boolean; printOnly?: boolean }
  | { type: "pp-summary"; pp: PayPeriod };

function buildRowItems(dates: string[], payPeriods: PayPeriod[]): RowItem[] {
  const items: RowItem[] = [];
  const sortedPPs = [...payPeriods].sort((a, b) => a.startDate.localeCompare(b.startDate));
  const endedPPs = new Set<string>();

  const findPP = (date: string) => sortedPPs.find((pp) => date >= pp.startDate && date <= pp.endDate);
  let lastPPKey = "";

  for (let i = 0; i < dates.length; i++) {
    const date = dates[i];
    const currentPP = findPP(date);
    const ppKey = currentPP?.startDate ?? "";
    const isNewPP = ppKey !== "" && ppKey !== lastPPKey;
    if (ppKey !== "") lastPPKey = ppKey;
    items.push({ type: "date", date, isNewPP });

    const nextDate = dates[i + 1];
    for (let ppIdx = 0; ppIdx < sortedPPs.length; ppIdx++) {
      const pp = sortedPPs[ppIdx];
      const ppStartKey = pp.startDate;
      if (endedPPs.has(ppStartKey)) continue;
      if (pp.startDate > dates[dates.length - 1]) continue;
      if (date === pp.endDate || (date <= pp.endDate && (!nextDate || nextDate > pp.endDate))) {
        items.push({ type: "pp-summary", pp });
        endedPPs.add(ppStartKey);
      }
    }
  }
  return items;
}

// Scrolls a grid cell fully into view inside the grid's own scroller. Can't use
// scrollIntoView({inline:"nearest"}): the sticky Date column and sticky header
// OVERLAY the scrollport, so "nearest" parks an edge cell underneath them (arrow-
// navigating to the first staff column left it hidden behind the Date column),
// and the right/bottom edges must be measured with clientWidth/Height so a
// non-overlay scrollbar (Windows) isn't counted as visible area.
function scrollCellIntoView(scroller: HTMLElement | null, cellKey: string) {
  const el = document.querySelector(`[data-cell="${cellKey}"]`) as HTMLElement | null;
  if (!el || !scroller) return;
  const sRect = scroller.getBoundingClientRect();
  const rect = el.getBoundingClientRect();
  const stickyLeft = scroller.querySelector("thead th")?.getBoundingClientRect().width ?? 0;
  const headerH = scroller.querySelector("thead")?.getBoundingClientRect().height ?? 0;
  const viewLeft = sRect.left + stickyLeft;
  const viewRight = sRect.left + scroller.clientWidth;
  const viewTop = sRect.top + headerH;
  const viewBottom = sRect.top + scroller.clientHeight;
  let dx = 0;
  let dy = 0;
  // Check the far edge first, then let the near edge win: if a cell somehow
  // can't fit both ways, revealing its left/top edge is the useful outcome.
  if (rect.right > viewRight) dx = rect.right - viewRight;
  if (rect.left < viewLeft) dx = rect.left - viewLeft;
  if (rect.bottom > viewBottom) dy = rect.bottom - viewBottom;
  if (rect.top < viewTop) dy = rect.top - viewTop;
  if (dx !== 0 || dy !== 0) scroller.scrollBy({ left: dx, top: dy });
}

type TooltipState = { text: string; x: number; y: number } | null;
type SetTooltip = (t: TooltipState) => void;

function showTip(setTooltip: SetTooltip, text: string, e: React.MouseEvent) {
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
  setTooltip({ text, x: rect.left + rect.width / 2, y: rect.bottom + 4 });
}

function WarningDot({ warnings, setTooltip }: { warnings: Warning[]; setTooltip: SetTooltip }) {
  if (warnings.length === 0) return null;
  // post-shift is the only hard (red) cell warning. Pay-period hour divergence
  // (over-/under-hours) is amber and surfaces in the Alerts modal, not as a red dot.
  const hasError = warnings.some((w) => w.type === "post-shift");
  const text = warnings.map((w) => w.message).join("\n");
  return (
    <span
      className={`absolute top-0 right-0 w-1.5 h-1.5 rounded-full ${hasError ? "bg-red-500" : "bg-amber-500"}`}
      onMouseEnter={(e) => showTip(setTooltip, text, e)}
      onMouseLeave={() => setTooltip(null)}
    />
  );
}

// A small colored shift-code pill used in the version changes list.
function ShiftChip({ st }: { st?: { code: string; color: string } }) {
  return (
    <span
      style={{ backgroundColor: st?.color ?? "#6b7280" }}
      className="inline-block px-1.5 py-0.5 rounded text-[11px] font-bold text-white leading-none"
    >
      {st?.code ?? "—"}
    </span>
  );
}

export function ScheduleGrid({
  canEdit = true,
  canLive = false,
  canAuto = false,
  canViewManual = false,
  staff,
  assignments: initialAssignments,
  shiftTypes,
  payPeriods,
  holidays,
  holidayRuleGroups,
  staffOverrides,
  staffingReqs,
  fairnessData,
  fairnessAverages,
  equityShiftCodes,
  followRules,
  countColumns = [],
  specialColumnOrder = null,
  printColumnRules = [],
  printAggregateColumns = [],
  dateFormat: dateFormatProp,
  defaultLiveScope = DEFAULT_LIVE_SCOPE,
  dayShading = DEFAULT_DAY_SHADING,
  printLayout = DEFAULT_PRINT_LAYOUT,
  exportFileName = null,
  exportFileNameMonth = null,
  exportFileNameRange = null,
  autoVersionMode = "auto",
  weekendStartDow,
  currentVersions = [],
  scheduleRequests = [],
  mutedAlertKeys = [],
  initialMonth = null,
}: Props) {
  const { zone, loaded: zoneLoaded } = useTimeZone(); // card #320
  const dateFormat = (dateFormatProp || DEFAULT_DATE_FORMAT) as DateFormatKey;
  const today = new Date();
  // Card #348: the Settings time zone's today (null until loaded in the browser); todayDate is
  // its local-midnight Date for the helpers that read local fields.
  const todayStr = useZonedToday(zone, zoneLoaded);
  const todayDate = todayStr ? parseDate(todayStr) : today;
  // Card #841: the page address's ?month starts the grid on that month, on the server and the
  // first paint alike (no flash of today's month after a reload).
  const [viewYear, setViewYear] = useState(() => initialMonth?.year ?? today.getFullYear());
  const [viewMonth, setViewMonth] = useState(() => initialMonth?.month ?? today.getMonth());
  const initialMonthRef = useRef(initialMonth ?? null);
  // Remember the viewed month across in-app navigation: returning to the schedule from
  // another tab (Requests/Settings/…) restores the month you left on. sessionStorage is
  // per browser-tab session, so a brand-new tab still opens on the current month. Restored
  // in a layout effect (not a lazy initializer) so SSR/first paint stays on `today` —
  // avoids a whole-grid hydration mismatch — then corrects before the browser paints.
  useLayoutEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const restore = monthToRestore(initialMonthRef.current, schedGet(sessionStorage, "yosched:viewMonth"));
      if (restore) {
        setViewYear(restore.year);
        setViewMonth(restore.month);
      }
    } catch {
      /* ignore storage failures (private mode) */
    }
  }, []);
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      schedSet(sessionStorage, "yosched:viewMonth", JSON.stringify({ year: viewYear, month: viewMonth }));
    } catch {
      /* ignore storage failures (private mode / quota) */
    }
    // Card #841: the month stays in the page address (other parameters kept), so a reload opens on it.
    try {
      const url = new URL(window.location.href);
      const m = monthParam(viewYear, viewMonth);
      if (url.searchParams.get("month") !== m) {
        url.searchParams.set("month", m);
        window.history.replaceState(window.history.state, "", url);
      }
    } catch {
      /* an address the browser refuses to rewrite: the tab's memory still restores the month */
    }
  }, [viewYear, viewMonth]);
  const viewKey = monthParam(viewYear, viewMonth);
  const viewKeyRef = useRef(viewKey);
  useEffect(() => { viewKeyRef.current = viewKey; }, [viewKey]);
  const [localAssignments, setLocalAssignments] = useState(initialAssignments);
  const [localRequests, setLocalRequests] = useState<GridRequest[]>(scheduleRequests);
  const [requestError, setRequestError] = useState<string | null>(null);
  // Transient summary after a paste (e.g. "12 set · 2 locked · 1 unknown code").
  const [pasteToast, setPasteToast] = useState<string | null>(null);
  const [picker, setPicker] = useState<PickerState>(null);
  // Request mode (toggled with "/"): bare letters create REQUESTS instead of
  // assignments, and an open picker shows its Request tab. Single source of
  // truth shared by the grid keyboard and the picker's active tab.
  const [requestMode, setRequestMode] = useState(false);
  // Whether request overlays (rings, letters, corner markers) are drawn on the
  // grid. Purely a display toggle — request data/editing are unaffected. Tied
  // to the "RQ" toolbar button and the "?" (Shift+/) hotkey. Persisted per
  // browser; defaults to shown.
  // Card #997: starts at the same value on the server and the first browser render; the saved
  // choice is restored before paint (with requestFilter and showPPRows, in the layout effect below).
  const [showRequests, setShowRequests] = useState<boolean>(SHOW_REQUESTS_FIRST);
  const toggleShowRequests = useCallback(() => {
    setShowRequests((v) => {
      const next = !v;
      try { schedSet(localStorage, "yosched:showRequests", String(next)); } catch { /* private mode / quota */ }
      return next;
    });
  }, []);
  // Card #993 P6: the violet bar's Done hides requests (RQ off), as the RQ button does; RQ or "?" brings them back.
  const turnRequestsOff = useCallback(() => {
    setShowRequests(false);
    try { schedSet(localStorage, "yosched:showRequests", "false"); } catch { /* private mode / quota */ }
  }, []);
  // Card #648: file changes shown on the schedule ("FM", file merge; card #841: was FM): a display toggle beside RQ, remembered
  // per browser; off on the server and the first render, restored before paint.
  const [showFileChanges, setShowFileChanges] = useState(false);
  const showFileChangesRef = useRef(false);
  useEffect(() => { showFileChangesRef.current = showFileChanges; }, [showFileChanges]);
  useLayoutEffect(() => {
    // A one-time restore from storage after hydration (the documented exception to this rule).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    try { if (schedGet(localStorage, "yosched:showFileChanges") === "true") setShowFileChanges(true); } catch { /* private mode */ }
  }, []);
  // Card #993 P3b (review #7102): "Not remembered: …" from the merge window that Show closed, kept until dismissed.
  const [mergeNote, setMergeNote] = useState<string | null>(null);
  const setFileChangesShown = useCallback((on: boolean) => {
    setShowFileChanges(on);
    try { schedSet(localStorage, "yosched:showFileChanges", String(on)); } catch { /* private mode / quota */ }
  }, []);
  // Card #993: `arrival` is the arrival at a month (load or month change) during which the read was started.
  const [pendingRead, setPendingRead] = useState<{ from: string; to: string; view: PendingView | null; arrival: number } | null>(null);
  // Card #993: a 403 (the merge setting's extra permission) stops the reads made with FM off.
  const [pendingForbidden, setPendingForbidden] = useState(false);
  // Bumped when the merge window stores new changes, so the marks are read again.
  const [fileRefresh, setFileRefresh] = useState(0);
  // Card #343: show on screen only the columns the print / PDF / Excel output shows (one
  // print column model: rule-hidden staff left out, print-only aggregate columns shown).
  // A display choice only, remembered per browser; defaults to off.
  // Starts off on the server and the first client render (no hydration mismatch), then the
  // saved choice is restored before paint, like the viewed month.
  const [printColumnsOnly, setPrintColumnsOnly] = useState(false);
  useLayoutEffect(() => {
    // A one-time restore from storage after hydration (the documented exception to this rule).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    try { if (schedGet(localStorage, "yosched:printColumnsOnly") === "true") setPrintColumnsOnly(true); } catch { /* private mode */ }
  }, []);
  // Which requests the RQ overlay draws: "all" (any non-terminal + denied), or one
  // status in isolation. Lets the scheduler see, e.g., only what's still unfulfilled,
  // or audit what was denied, without losing the others. Persisted per browser.
  const [requestFilter, setRequestFilter] = useState<RequestFilter>(REQUEST_FILTER_FIRST);
  const [requestMenuOpen, setRequestMenuOpen] = useState(false);
  // Card #623: Print, Export year and Merge with a file sit under one Import/Export menu.
  const [ioMenuOpen, setIoMenuOpen] = useState(false);
  const ioMenuButtonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!ioMenuOpen) return;
    // Escape hands focus back to the button, so a keyboard user is not left on a removed item (review #3744).
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setIoMenuOpen(false); ioMenuButtonRef.current?.focus(); } };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [ioMenuOpen]);
  // Picking a filter mode implies "show requests" — turn the overlay on so the
  // choice is visible immediately, and persist both.
  const chooseRequestFilter = useCallback((f: RequestFilter) => {
    setRequestFilter(f);
    setShowRequests(true);
    setRequestMenuOpen(false);
    try {
      schedSet(localStorage, "yosched:requestFilter", f);
      schedSet(localStorage, "yosched:showRequests", "true");
    } catch { /* private mode / quota */ }
  }, []);
  // Request mode creates/edits PENDING requests, so a filter that hides pending
  // ("approved"/"denied" only) would mask the very requests being entered. On
  // entering request mode, widen to "all" if the current filter hides pending.
  // Transient (not persisted) so the saved preference returns next session, and
  // only on the mode transition so it never fights a deliberate in-mode re-pick.
  useEffect(() => {
    if (!requestMode) return;
    setRequestFilter((f) => (f === "approved" || f === "denied" ? "all" : f));
  }, [requestMode]);
  const [saving, setSaving] = useState<string | null>(null);
  const [dragSource, setDragSource] = useState<{ staffId: string; date: string } | null>(null);
  const [dragOver, setDragOver] = useState<string | null>(null);
  const [activeRow, setActiveRow] = useState<string | null>(null);
  const [activeCol, setActiveCol] = useState<string | null>(null);
  // The active cell can live in a STAFF column (activeCol = staffId) OR a DEDICATED
  // column (activeDedCol = shiftTypeId). Invariant: at most one of the two is set at
  // a time (the "only one active column kind" rule). activeRow (the date) is shared.
  // This lets arrow navigation, copy/paste, and Delete treat dedicated cells as
  // first-class grid cells, on par with staff cells.
  const [activeDedCol, setActiveDedCol] = useState<string | null>(null);
  const [hoverCol, setHoverCol] = useState<string | null>(null);
  // The date row under the mouse. Hover outlines the staff header and the date
  // (HOVER_OUTLINE); a selected header or date keeps its solid fill (card #81).
  const [hoverRow, setHoverRow] = useState<string | null>(null);
  const [tooltip, setTooltip] = useState<{ text: string; x: number; y: number } | null>(null);
  const [autoLoading, setAutoLoading] = useState(false);

  // ── "Live" mode (#231): interactive what-if scheduling ──
  // S2 skeleton: enter fetches the engine input bundle once, runs a NO-OP
  // constrained re-solve (applyScenario with no pins/frees) to prove the client
  // engine reproduces the current grid, and wires Accept (existing PUT) / Cancel.
  // Editing → ripple highlight is S3; rendering still flows through the saved
  // grid + suggestion overlay for now.
  const [liveMode, setLiveMode] = useState(false);
  // Card #299/#655: the Export dialog, with the month on screen frozen at the click.
  const [exportMonth, setExportMonth] = useState<YearMonth | null>(null);
  const showExport = exportMonth !== null;
  const [liveLoading, setLiveLoading] = useState(false);
  const [liveOutcome, setLiveOutcome] = useState<ScenarioOutcome | null>(null);
  // How wide the engine may re-solve to compensate for an edit (user-selectable in
  // the Live banner). "pp" (default) re-solves the pay period(s) you touched — enough
  // to rebalance PP hours without churning the whole month; "day" frees the touched
  // day(s); "range" re-solves everything. "limited" (#248 Option 4) is the tightest:
  // it frees minimally and widens only as coverage needs — least churn, but it does
  // NOT rebalance PP hours (so hours can drift; switch to "pp" to rebalance).
  const [liveScope, setLiveScope] = useState<LiveScope>(defaultLiveScope);
  // Hard-rejected pins from the most recent edit (snap-back reasons for the banner).
  const [liveReject, setLiveReject] = useState<ScenarioPinRejection[]>([]);
  // The "this cell can't take that shift" reason, anchored next to the offending
  // cell (red popover + red cell boundary) instead of a top-of-page toast.
  // Anchored cell popover. variant "reject" = red (a blocked edit); "advisory" =
  // amber (a non-blocking heads-up, e.g. an unapprove that left a shift behind).
  const [rejectPopover, setRejectPopover] = useState<{ cellKey: string; text: string; top: number; left: number; variant: "reject" | "advisory" } | null>(null);
  const clearReject = () => { setLiveReject([]); setRejectPopover(null); };
  // Mirror of liveMode for the document-level keyboard/paste listeners, which close
  // over their effect's scope and would otherwise read a stale value.
  const liveModeRef = useRef(false);
  // The fetched engine input with the current grid (saved DB ∪ previewed
  // suggestions) as its baseline; the un-overlaid saved DB cells (for the Accept
  // diff); and the sandbox undo/redo stacks (a SEPARATE stack from the persisted
  // grid undo — populated in S3 when edits exist).
  const liveInputRef = useRef<AutoScheduleInput | null>(null);
  // The re-solve base for edits: the bundle, but with existingAssignments = the
  // COMPLETE enter-time grid (incl. cells the engine filled into empty slots on
  // enter), each carrying its true lock flag. Re-solving from this — rather than the
  // bundle's possibly-partial existingAssignments — ensures every displayed cell is
  // a baseline cell, so Day/PP scope containment holds even on incomplete grids
  // (out-of-scope cells stay locked → preserved).
  const liveBaseInputRef = useRef<AutoScheduleInput | null>(null);
  // The grid as it stood the instant Live was entered (key → shiftTypeId) — the
  // reference for the RIPPLE highlight (which cells changed since you entered).
  const liveInitialGridRef = useRef<Map<string, string>>(new Map());
  // The SAVED DB grid at enter time (key → shiftTypeId), captured BEFORE any
  // overlay. Accept persists every outcome cell that differs from THIS, so the
  // engine's enter-time fills of empty slots get committed too (WYSIWYG) — not
  // just the user's later edits.
  const liveSavedGridRef = useRef<Map<string, string>>(new Map());
  // The user's accumulated explicit edits this session (key → shiftTypeId). These
  // PIN (lock) on every re-solve so the engine never overrides a deliberate edit;
  // everything not locked/pinned is freed so the engine re-solves it to compensate
  // (the "ripple"). A clear/free removes the cell's pin.
  const livePinsRef = useRef<Map<string, string>>(new Map());
  // Cells the user EXPLICITLY emptied this session (drag source, Delete) — keys
  // `${staffId}:${date}`. These are always freed (ring 0) on every re-solve so the
  // engine refills them; without tracking them separately, minimal freeing (#248
  // Option 4) would leave a dragged-away cell stuck at its stale value. Pinning a
  // cell removes it from this set.
  const liveFreesRef = useRef<Set<string>>(new Set());
  // Dates the user has touched this session — the anchor for the "day"/"pp" scope
  // (only periods/days containing a touched date are re-solved).
  const liveTouchedRef = useRef<Set<string>>(new Set());
  // Sandbox undo/redo: each entry snapshots the accumulated pins, explicit frees,
  // touched-dates, AND the resulting outcome, so reverting restores all four
  // (editing can continue).
  type LiveSnap = { pins: Map<string, string>; frees: Set<string>; touched: Set<string>; outcome: ScenarioOutcome };
  const liveUndoStack = useRef<LiveSnap[]>([]);
  const liveRedoStack = useRef<LiveSnap[]>([]);
  useEffect(() => { liveModeRef.current = liveMode; }, [liveMode]);

  // Multi-select state
  const [selection, setSelection] = useState<Set<string>>(new Set());
  const [selectionAnchor, setSelectionAnchor] = useState<{ staffId: string; date: string } | null>(null);

  const [showMonthPicker, setShowMonthPicker] = useState(false);
  // Reverse dedicated-column entry: which dedicated cell is being edited (by
  // shift type + date) and its in-progress text. Null when not editing.
  const [dedEdit, setDedEdit] = useState<{ shiftTypeId: string; date: string } | null>(null);
  const [dedEditValue, setDedEditValue] = useState("");
  const dedCancelRef = useRef(false); // set when Escape cancels a dedicated-cell edit
  // Isolated selection for a dedicated column (ICU/CARD) — a contiguous date range
  // within ONE column, used only for clipboard copy/paste. Kept entirely separate from
  // the staff `selection` Set; any staff-cell interaction clears it so staff copy/paste
  // precedence is never affected. dedAnchorRef remembers the last dedicated cell touched
  // (plain click or shift+click) so shift+click can extend a range.
  const [dedSelection, setDedSelection] = useState<{ shiftTypeId: string; dates: string[] } | null>(null);
  const dedAnchorRef = useRef<{ shiftTypeId: string; date: string } | null>(null);
  // Dedicated-column drag-select state, mirroring the staff dragSelecting refs. While
  // a shift-drag is in progress within one dedicated column, onMouseEnter extends the
  // date range; the shared document mouseup listener clears dedDragging too.
  const dedDragging = useRef(false);
  const dedDragMoved = useRef(false);
  // Re-entrancy guard for clipboard paste. The document "paste" listener re-subscribes
  // whenever assignmentMap changes (our own optimistic update does that mid-await), so a
  // second paste firing during an in-flight one could double-apply from stale snapshot
  // state. While a paste is committing, ignore further paste events.
  const pasteBusyRef = useRef(false);
  // "Show all staff" override (past months only) — not persisted, default off.
  const [showAllStaff, setShowAllStaff] = useState(false);
  const [showPPRows, setShowPPRows] = useState<boolean>(SHOW_PP_ROWS_FIRST);
  // Card #997: a one-time restore of the remembered toolbar toggles after hydration (the
  // documented exception to this rule), before the browser paints.
  useLayoutEffect(() => {
    let ls: Storage | null = null;
    try { ls = localStorage; } catch { /* storage refused (private mode): the first values stand */ }
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setShowRequests(readShowRequests(ls));
    setRequestFilter(readRequestFilter(ls));
    setShowPPRows(readShowPPRows(ls));
  }, []);
  const monthPickerRef = useRef<HTMLDivElement>(null);

  // --- Versioning ---
  // Current (last saved/restored) version per "year-month". Seeded from the
  // server and updated optimistically when the user saves a new version.
  const [currentVersionMap, setCurrentVersionMap] = useState<Map<string, CurrentVersionMeta>>(
    () => new Map(currentVersions.map((v) => [`${v.year}-${v.month}`, v])),
  );
  const [showVersions, setShowVersions] = useState(false);
  const [versionList, setVersionList] = useState<VersionRow[] | null>(null);
  const [versionsLoading, setVersionsLoading] = useState(false);
  const [versionComment, setVersionComment] = useState("");
  const [versionBusy, setVersionBusy] = useState(false);
  // When set, the panel shows the change list for a version instead of the list.
  const [changesView, setChangesView] = useState<{ version: VersionRow; loading: boolean; data: ChangesResponse | null } | null>(null);
  const versionsPanelRef = useRef<HTMLDivElement>(null);

  const focalVersion = currentVersionMap.get(`${viewYear}-${viewMonth}`) ?? null;

  // Hash of the live focal month — compared against the saved version's hash to
  // tell whether the schedule has drifted since it was last saved/restored.
  const liveMonthHash = useMemo(
    () =>
      hashSnapshot(
        localAssignments
          .filter((a) => dateInMonth(a.date, viewYear, viewMonth))
          .map((a) => ({ staffId: a.staffId, date: a.date, shiftTypeId: a.shiftTypeId, isLocked: a.isLocked })),
      ),
    [localAssignments, viewYear, viewMonth],
  );
  const monthModified = focalVersion ? focalVersion.snapshotHash !== liveMonthHash : false;

  // Card #173 / #301 — printing. The printed title and footer are the Settings
  // templates (lib/print-layout). They are written straight into their print-only
  // elements: once now, and again on `beforeprint` (fires for the Print button AND
  // the browser's own print), so {DATE}/{TIME} are the print time without waiting for
  // a React render. React renders those elements empty, so it never fights the text.
  // The Print button and Ctrl/Cmd+P both go through printMonth, which first warns
  // when the month has edits not in its saved version.
  const printTitleRef = useRef<HTMLDivElement>(null);
  const printFooterRef = useRef<HTMLDivElement>(null);
  // Card #312: the printed version number lives in a ref, so the beforeprint stamp uses
  // the number Print just ensured, never a stale render's.
  const printVersionRef = useRef<number | null>(null);
  useEffect(() => { printVersionRef.current = focalVersion ? focalVersion.versionNumber : null; }, [focalVersion]);
  const printCtx = useCallback(
    (printedAt: Date, version: number | null): PrintTemplateContext => ({
      year: viewYear,
      month: viewMonth,
      printedAt,
      dateFormat,
      zone,
      version,
    }),
    [viewYear, viewMonth, dateFormat, zone],
  );
  const stampPrint = useCallback((version: number | null) => {
    const now = new Date();
    if (printTitleRef.current) printTitleRef.current.textContent = renderPrintTemplate(printLayout.header.text, printCtx(now, version));
    if (printFooterRef.current) printFooterRef.current.textContent = footerLine(printLayout.footer.text, printCtx(now, version));
  }, [printCtx, printLayout.header.text, printLayout.footer.text]);
  useEffect(() => {
    const stamp = () => stampPrint(printVersionRef.current);
    stamp();
    window.addEventListener("beforeprint", stamp);
    return () => window.removeEventListener("beforeprint", stamp);
  }, [stampPrint, focalVersion]);
  // Card #301: the date block is one column, or DATE + DAY.
  const dateCols = printLayout.splitDateDay ? 2 : 1;

  // Card #312: Print and Export save a version first when a month changed or has none.
  // Refs give the async flows the CURRENT screen and versions after their wait.
  const currentVersionMapRef = useRef(currentVersionMap);
  useEffect(() => { currentVersionMapRef.current = currentVersionMap; }, [currentVersionMap]);
  const showingRef = useRef({ year: viewYear, month: viewMonth, hash: liveMonthHash });
  useEffect(() => { showingRef.current = { year: viewYear, month: viewMonth, hash: liveMonthHash }; }, [viewYear, viewMonth, liveMonthHash]);
  // Codex r1: a pending Print must not print another page (grid unmounted) or Live cells.
  const printMountedRef = useRef(false);
  useEffect(() => { printMountedRef.current = true; return () => { printMountedRef.current = false; }; }, []);
  const showingNow = useCallback(() => (printMountedRef.current ? { ...showingRef.current, live: liveModeRef.current } : null), []);
  const adoptVersions = useCallback((vs: VersionMeta[]) => {
    const next = new Map(currentVersionMapRef.current);
    for (const v of vs) next.set(`${v.year}-${v.month}`, v);
    currentVersionMapRef.current = next;
    setCurrentVersionMap(next);
  }, []);
  const ensureVersions = useCallback(
    (kind: "print" | "export", comment: string) => (months: Parameters<typeof postEnsure>[4]) => postEnsure(fetch, "/api/versions/ensure", kind, comment, months),
    [],
  );
  const autoVersionOn = !liveMode && canEdit && autoVersionMode !== "off";
  // One Print at a time: a second click while the first waits for the server is ignored.
  const [printGate] = useState(() => exclusive((run: () => Promise<void>) => run()));
  // Card #476: Print builds the month as a PDF (the year export's page) from the cells frozen at
  // the click and prints that, not the web page. One printer per grid keeps the last PDF alive
  // until the next print, so its print dialog is never cut off.
  const scheduleInputRef = useRef<(live: boolean) => ExportScheduleInput>(null!);
  const pdfPrinterRef = useRef<ReturnType<typeof createPdfPrinter> | null>(null);
  useEffect(() => () => { pdfPrinterRef.current?.dispose(); pdfPrinterRef.current = null; }, []);
  const printPdf = useCallback(async (frozen: ExportScheduleInput, year: number, month: number, versionNumber: number | null) => {
    if (!printMountedRef.current) return;
    let bytes: Uint8Array;
    try {
      bytes = await buildMonthPdf(withPrintedVersion(frozen, year, month, versionNumber), year, month, new Date(), () => fetchPdfFonts(BASE_PATH, frozen.printLayout.pdfFont));
    } catch (e) {
      if (printMountedRef.current) window.alert(`Print failed: ${e instanceof Error ? e.message : String(e)}. Nothing was printed.`);
      return;
    }
    if (!printMountedRef.current) return;
    const printer = (pdfPrinterRef.current ??= createPdfPrinter(browserPdfPrintEnv()));
    const outcome = await printer.print(bytes);
    if (outcome === "failed" && printMountedRef.current) {
      window.alert("The browser blocked printing the PDF. Allow pop-ups for this site and try again.");
    }
  }, []);
  const printMonth = useCallback(() => printGate(async () => {
    const year = viewYear, month = viewMonth;
    if (!autoVersionOn) {
      const warning = unsavedPrintWarning(focalVersion ? focalVersion.versionNumber : null, monthModified);
      if (warning && !window.confirm(warning)) return;
      // Frozen at the click (after the confirm): what the screen shows, Live what-if included.
      const frozen = scheduleInputRef.current(liveModeRef.current);
      await printPdf(frozen, year, month, focalVersion ? focalVersion.versionNumber : null);
      return;
    }
    // Frozen at the click, from the same saved cells as `liveMonthHash`.
    const frozen = scheduleInputRef.current(false);
    let printedVersion: number | null = null;
    await runPrintFlow({
      mode: autoVersionMode,
      frozen: { year: viewYear, month: viewMonth, hash: liveMonthHash },
      currentOf: (y, m) => currentVersionMapRef.current.get(`${y}-${m}`) ?? null,
      confirm: (t) => window.confirm(t),
      ensure: ensureVersions("print", autoVersionComment("print", new Date(), dateFormat, zone)),
      showing: showingNow,
      adopt: adoptVersions,
      stamp: (n) => { printVersionRef.current = n; stampPrint(n); printedVersion = n; },
      print: () => printPdf(frozen, year, month, printedVersion),
      alert: (t) => window.alert(t),
    });
  }), [printGate, autoVersionOn, autoVersionMode, focalVersion, monthModified, viewYear, viewMonth, liveMonthHash, ensureVersions, dateFormat, zone, adoptVersions, stampPrint, showingNow, printPdf]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "p") {
        e.preventDefault();
        void printMonth();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [printMonth]);

  // Load the version list whenever the panel is open and the focal month changes.
  useEffect(() => {
    if (!showVersions) return;
    let cancelled = false;
    setVersionsLoading(true);
    setVersionList(null);
    fetch(`/api/versions?year=${viewYear}&month=${viewMonth}`)
      .then((r) => (r.ok ? r.json() : { versions: [] }))
      .then((d) => { if (!cancelled) setVersionList(d.versions); })
      .catch(() => { if (!cancelled) setVersionList([]); })
      .finally(() => { if (!cancelled) setVersionsLoading(false); });
    return () => { cancelled = true; };
  }, [showVersions, viewYear, viewMonth]);

  const saveVersion = useCallback(async () => {
    if (liveMode) return; // no version writes while a Live sandbox is active
    // Nothing new since the current version — confirm before saving a duplicate.
    if (focalVersion && !monthModified) {
      if (!window.confirm(`No changes since version ${focalVersion.versionNumber}. Save an identical version anyway?`)) return;
    }
    setVersionBusy(true);
    try {
      const res = await fetch("/api/versions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ year: viewYear, month: viewMonth, comment: versionComment.trim() || undefined }),
      });
      if (!res.ok) { alert("Could not save version"); return; }
      const { version } = (await res.json()) as { version: VersionRow };
      setCurrentVersionMap((m) => {
        const next = new Map(m);
        next.set(`${viewYear}-${viewMonth}`, {
          year: viewYear,
          month: viewMonth,
          versionNumber: version.versionNumber,
          comment: version.comment,
          snapshotHash: version.snapshotHash,
          savedAt: version.createdAt,
        });
        return next;
      });
      setVersionList((list) => [version, ...(list ?? []).map((x) => ({ ...x, isCurrent: false }))]);
      setVersionComment("");
    } finally {
      setVersionBusy(false);
    }
  }, [viewYear, viewMonth, versionComment, focalVersion, monthModified, liveMode]);

  const restoreVersion = useCallback(async (v: VersionRow) => {
    if (liveMode) return; // no version restore while a Live sandbox is active
    const label = v.comment ? `v${v.versionNumber} — “${v.comment}”` : `v${v.versionNumber}`;
    if (!window.confirm(
      `Restore ${MONTH_NAMES[viewMonth]} ${viewYear} to ${label}?\n\n` +
      `The current state of this month will be auto-saved as a new version first, then replaced.`,
    )) return;
    setVersionBusy(true);
    try {
      const res = await fetch(`/api/versions/${v.id}/restore`, { method: "POST" });
      if (res.ok) {
        // The month's assignments were rewritten server-side; reload to resync.
        window.location.reload();
        return;
      }
      const data = await res.json().catch(() => null);
      alert(data?.error ?? "Restore failed");
    } catch {
      alert("Restore failed");
    } finally {
      setVersionBusy(false);
    }
  }, [viewYear, viewMonth, liveMode]);

  const openChanges = useCallback(async (v: VersionRow) => {
    setChangesView({ version: v, loading: true, data: null });
    const empty: ChangesResponse = { previousVersionNumber: null, summary: { added: 0, removed: 0, changed: 0, locked: 0, total: 0 }, changes: [] };
    let data: ChangesResponse = empty;
    try {
      const res = await fetch(`/api/versions/${v.id}/changes`);
      if (res.ok) data = await res.json();
    } catch { /* keep empty */ }
    // Ignore if the user navigated away to a different version meanwhile.
    setChangesView((cur) => (cur && cur.version.id === v.id ? { version: v, loading: false, data } : cur));
  }, []);

  const closeVersions = useCallback(() => { setShowVersions(false); setChangesView(null); }, []);
  useEscape(() => { if (changesView) setChangesView(null); else setShowVersions(false); });
  useEscape(() => setShowAlerts(false));
  useEscape(() => setShowHelp(false));

  // Alerts + Help modals (the alerts sidebar was replaced by an Alerts button).
  const [showAlerts, setShowAlerts] = useState(false);
  // Alert-modal sections that are collapsed (by category). Empty = all expanded.
  // Seeded with every category so the modal opens fully collapsed (category
  // overview); the user expands the one they want.
  const [collapsedAlertSections, setCollapsedAlertSections] = useState<Set<string>>(() => new Set(ALERT_CATEGORIES));
  // Every time the Alerts modal opens, reset to all-collapsed so it always opens
  // to the compact category overview regardless of last session's expansions.
  // useLayoutEffect (not useEffect) so the reset lands before paint — no flash of
  // a previously-expanded section.
  useLayoutEffect(() => {
    if (showAlerts) setCollapsedAlertSections(new Set(ALERT_CATEGORIES));
  }, [showAlerts]);
  const [showHelp, setShowHelp] = useState(false);
  // Card #611: the Merge with a file dialog.
  const [showMerge, setShowMerge] = useState(false);
  // Card #993 P3c-2: the Pairings list, from the FM bar.
  const [showPairings, setShowPairings] = useState(false);
  // Card #993 P5-2: the merge history, from the FM bar's More menu.
  const [showMergeHistory, setShowMergeHistory] = useState(false);
  // Card #1029: the Spreadsheet connector dialog (connector keys + the Excel macro).
  const [showConnector, setShowConnector] = useState(false);
  // The FM bar's More ▾ menu is open: like the Import/Export menu, a key typed then must not edit a cell.
  const [fmMoreOpen, setFmMoreOpen] = useState(false);
  // An Undo from either history (the dialog's or the bar's) may finish after its window closed: Live is
  // read then, so a reload never drops the Live sandbox (review #7182).
  const mergeUndone = useCallback(() => undoneOnPage(() => liveModeRef.current), []);
  // Transient highlight on the day-row a user jumps to from the Alerts modal.
  const [flashDate, setFlashDate] = useState<string | null>(null);
  const flashTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (flashTimer.current) clearTimeout(flashTimer.current); }, []);
  // Scroll the grid to a day-row and flash it. Used by the Alerts modal.
  const jumpToDate = useCallback((date: string) => {
    setShowAlerts(false);
    requestAnimationFrame(() => {
      const scroller = scrollRef.current;
      const row = scroller?.querySelector(`tr[data-date="${date}"]`) as HTMLElement | null;
      const thead = scroller?.querySelector("thead") as HTMLElement | null;
      if (scroller && row) scroller.scrollTop = row.offsetTop - (thead?.clientHeight ?? 0);
      setFlashDate(date);
      if (flashTimer.current) clearTimeout(flashTimer.current);
      flashTimer.current = setTimeout(() => setFlashDate(null), 1600);
    });
  }, []);

  // Shift+drag-select state
  const dragSelecting = useRef(false);
  const dragSelectMoved = useRef(false);
  const dragSelectAnchor = useRef<{ staffId: string; date: string } | null>(null);

  // Distinguishing a shift+CLICK from a shift+DRAG. A shift-press starts drag mode
  // immediately, so a Windows physical-mouse press that skids a few pixels into the
  // neighbouring cell fires a stray drag `mouseenter` that recomputes the rectangle
  // one cell short — and because the button is released over the neighbour, no click
  // ever fires on the pressed cell to correct it (the reported "A1..A7 selects
  // A1..A6"; a Mac trackpad tap doesn't skid, so it never reproduced there). We
  // track the press point + cell and, on release, treat the gesture as a click
  // (endpoint = the pressed cell, authoritative) when the pointer never moved beyond
  // SHIFT_CLICK_SLOP px OR was released back over the pressed cell. A genuine drag
  // fails both and keeps its swept selection.
  const SHIFT_CLICK_SLOP = 10;
  const dragDownPoint = useRef<{ x: number; y: number } | null>(null);
  const dragDownCell = useRef<{ staffId: string; date: string } | null>(null);
  const dragBeyondSlop = useRef(false);
  const dedDownPoint = useRef<{ x: number; y: number } | null>(null);
  const dedDownCell = useRef<{ shiftTypeId: string; date: string } | null>(null);
  const dedBeyondSlop = useRef(false);
  // Kept current each render so the once-registered mouseup listener finalizes with
  // the latest gridStaff/dates instead of a stale first-render closure.
  const computeRectRef = useRef<typeof computeRectSelection | null>(null);

  // Undo/redo stacks — each entry is a group of changes applied together
  type UndoOp = { staffId: string; date: string; prev: AssignmentData | null; next: AssignmentData | null };
  // Tagged-union undo stack so assignments AND requests share one chronological
  // Cmd-Z / redo. Request entries are id-stable: undo/redo recreate a request
  // under its ORIGINAL id (via /restore) so no other stack entry goes stale.
  type UndoEntry =
    | { kind: "assignment"; ops: UndoOp[] }
    | { kind: "request-create"; snapshots: RequestSnapshot[] }
    | { kind: "request-delete"; snapshots: RequestSnapshot[] }
    // approve/deny/reset that changed EXACTLY ONE request (no co-approval
    // cascade) — reversible by a single PATCH. undo/redo PATCH it back and apply
    // the returned affected window.
    | { kind: "request-status"; item: { id: string; from: RequestStatus; to: RequestStatus } }
    // approve/deny/reset that changed MULTIPLE requests (a multi-cell batch, or a
    // co-approval cascade that also moved neighbours). Holds every change IN THE ORDER
    // IT HAPPENED (card #70): undo replays them newest-first (an approval's co-approvals
    // before the approval, so its stored inverse meets the grid it left), redo oldest-first.
    | { kind: "request-status-multi"; items: { id: string; from: RequestStatus; to: RequestStatus }[] };
  const undoStack = useRef<UndoEntry[]>([]);
  const redoStack = useRef<UndoEntry[]>([]);
  const scrollRef = useRef<HTMLDivElement>(null);

  const dates = useMemo(
    () => monthGridDates(viewYear, viewMonth, payPeriods),
    [viewYear, viewMonth, payPeriods],
  );

  // The actual calendar month (not the week-padded display range) — Auto-schedule
  // and Clear Auto operate on this so the server expands to pay-period edges
  // instead of swallowing a whole extra pay period when the week padding lands on
  // the next period's first day. The grid still DISPLAYS the week-padded `dates`.
  const monthBounds = useMemo(
    () => calendarMonthBounds(viewYear, viewMonth),
    [viewYear, viewMonth],
  );

  const firstOfMonth = `${viewYear}-${String(viewMonth + 1).padStart(2, "0")}-01`;
  const lastOfMonth = toDateStr(new Date(viewYear, viewMonth + 1, 0));

  // Card #462: a month ending on the weekend's first day (Settings) also PRINTS the weekend's
  // second day, so a paired weekend shift prints whole. `dates` (what is scheduled, navigated,
  // selected and sent to Auto-generate) is never widened: only the rendered rows and the
  // print-derived values use `renderDates` / `printLast`. When the day is not already a grid
  // row, its row is print-only (hidden on screen, so it can never be focused or edited).
  const printExtra = useMemo(() => printExtraDate(lastOfMonth, weekendStartDow), [lastOfMonth, weekendStartDow]);
  const printLast = printExtra ?? lastOfMonth;
  const renderDates = useMemo(() => (printExtra && !dates.includes(printExtra) ? [...dates, printExtra] : dates), [dates, printExtra]);
  const printedDayCount = Number(lastOfMonth.slice(8, 10)) + (printExtra ? 1 : 0);

  const pastMonth = isPastMonth(viewYear, viewMonth, todayDate);

  const offShiftTypeIds = useMemo(
    () => new Set(shiftTypes.filter((st) => st.isOffShift).map((st) => st.id)),
    [shiftTypes],
  );

  // The columns actually rendered for the displayed month. Past months show only
  // staff who were scheduled (real, non-off-shift assignment); current/future
  // show the active roster. `showAllStaff` overrides suppression on past months.
  const visibleStaff = useMemo(
    () =>
      visibleStaffForMonth(
        staff,
        localAssignments,
        firstOfMonth,
        printLast, // card #462: someone who works only the printed extra day still gets a column
        pastMonth,
        showAllStaff,
        offShiftTypeIds,
      ),
    [staff, localAssignments, firstOfMonth, printLast, pastMonth, showAllStaff, offShiftTypeIds],
  );

  // Card #465: the staff who belong to the month itself (without the printed extra day). The
  // month's hours and request alerts use this list, so someone who works only the extra day
  // gets a column but no alert for this month.
  const monthStaff = useMemo(
    () =>
      printExtra
        ? visibleStaffForMonth(
            staff,
            localAssignments,
            firstOfMonth,
            lastOfMonth,
            pastMonth,
            showAllStaff,
            offShiftTypeIds,
          )
        : visibleStaff,
    [printExtra, visibleStaff, staff, localAssignments, firstOfMonth, lastOfMonth, pastMonth, showAllStaff, offShiftTypeIds],
  );

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const row = el.querySelector(`tr[data-date="${firstOfMonth}"]`) as HTMLElement | null;
    const thead = el.querySelector("thead") as HTMLElement | null;
    if (row && thead) {
      el.scrollTop = row.offsetTop - thead.offsetHeight;
    }
  }, [firstOfMonth]);

  // Empty cells default to blank (no assignment). An off-day "X" is now an
  // explicit choice the scheduler makes via the shift picker, not an
  // auto-filled default — so a cell with no shift reads as "unscheduled"
  // rather than "off".

  const rowItems = useMemo(() => {
    const items = buildRowItems(dates, payPeriods);
    // Card #462: the print-only extra day goes last, with no pay-period summary after it.
    if (printExtra && !dates.includes(printExtra)) {
      const ppOf = (d: string) => payPeriods.find((pp) => d >= pp.startDate && d <= pp.endDate)?.startDate ?? "";
      const pp = ppOf(printExtra);
      items.push({ type: "date", date: printExtra, isNewPP: pp !== "" && pp !== ppOf(dates[dates.length - 1] ?? ""), printOnly: true });
    }
    return items;
  }, [dates, payPeriods, printExtra]);

  const assignmentMap = useMemo(() => {
    const map = new Map<string, AssignmentData>();
    for (const a of localAssignments) {
      map.set(`${a.staffId}:${a.date}`, a);
    }
    return map;
  }, [localAssignments]);

  const shiftTypeMap = useMemo(() => {
    const map = new Map<string, ShiftType>();
    for (const st of shiftTypes) map.set(st.id, st);
    return map;
  }, [shiftTypes]);
  // Card #648: the pending file changes of the shown days, outside Live, for someone who may merge;
  // a reply for other days is dropped. Card #993: read with FM off too (the FM count and FM turning
  // itself on), unless the server said this user may not merge.
  const fileFrom = renderDates[0];
  const fileTo = renderDates[renderDates.length - 1];
  // Card #993: each arrival at a month (load or month change) gets its own number, so A → B → A
  // never reuses a read from the first visit. Declared before the read, so a read started in the
  // same commit as a month change carries the new number.
  const arrivalRef = useRef(0);
  useEffect(() => { arrivalRef.current++; }, [viewKey]);
  useEffect(() => {
    if (liveMode || !canEdit || (!showFileChanges && pendingForbidden)) return; // the marks below ignore an earlier read
    let live = true;
    const ac = new AbortController();
    const arrival = arrivalRef.current;
    void (async () => {
      try {
        const r = await fetch(`/api/schedule/merge/pending?start=${fileFrom}&end=${fileTo}`, { signal: ac.signal });
        const b = await r.json().catch(() => null);
        if (!live) return;
        if (r.status === 403) setPendingForbidden(true);
        setPendingRead({ from: fileFrom, to: fileTo, view: r.ok && b ? (b as PendingView) : null, arrival });
      } catch { if (live) setPendingRead({ from: fileFrom, to: fileTo, view: null, arrival }); }
    })();
    return () => { live = false; ac.abort(); };
  }, [showFileChanges, liveMode, canEdit, fileFrom, fileTo, fileRefresh, pendingForbidden]);
  // Only a read of exactly the shown days counts (a month change shows nothing until its own read).
  const pendingView = pendingRead && pendingRead.from === fileFrom && pendingRead.to === fileTo ? pendingRead.view : null;
  // Card #993: what the bar may say. Only a good read of exactly the shown days says "none waiting".
  const pendingReadState: BarRead = !pendingRead || pendingRead.from !== fileFrom || pendingRead.to !== fileTo ? "reading" : pendingRead.view ? "ok" : "failed";
  // Card #993: the FM button's count, the viewed month's people-and-days with a waiting change (every column).
  const fileMonthCount = useMemo(() => (liveMode || !canEdit ? null : pendingMonthCount(pendingView, viewYear, viewMonth)), [liveMode, canEdit, pendingView, viewYear, viewMonth]);
  // Card #993: FM turns itself on once per arrival at a month with waiting changes, from a read
  // started during that arrival; turning it off sticks until the next arrival. An arrival in Live is used up.
  const autoOnHandled = useRef<number | null>(null);
  useEffect(() => {
    const d = autoOnDecision({
      arrival: arrivalRef.current, handled: autoOnHandled.current,
      readArrival: pendingRead && pendingRead.from === fileFrom && pendingRead.to === fileTo ? pendingRead.arrival : null,
      count: fileMonthCount, fmOn: showFileChanges, liveMode, canEdit,
    });
    if (d.handled) autoOnHandled.current = arrivalRef.current;
    if (d.turnOn) setFileChangesShown(true);
  }, [viewKey, pendingRead, fileFrom, fileTo, fileMonthCount, showFileChanges, liveMode, canEdit, setFileChangesShown]);
  // Card #993 review: turning FM off by hand answers this arrival at once, so a read still on its
  // way (FM restored on, or turned on before the first read) can't turn it back on.
  const turnFileChangesOff = useCallback(() => {
    autoOnHandled.current = arrivalRef.current;
    setFileChangesShown(false);
  }, [setFileChangesShown]);
  const fileMarks = useMemo(() => (showFileChanges && !liveMode && pendingView
    ? fileChangeMarks(pendingView, (id) => shiftTypeMap.get(id)?.code ?? "?", (sid, d) => assignmentMap.get(`${sid}:${d}`)?.shiftTypeId ?? null)
    : new Map<string, FileMark>()), [showFileChanges, liveMode, pendingView, shiftTypeMap, assignmentMap]);
  const fileMarksRef = useRef(fileMarks);
  // Card #842: what "Download the merged file" will change in the file, asked in the merge panel.
  // It is kept with the same file and choices, asked again once the schedule's cells settle after a
  // change, and dropped with FM off or in Live; a late or failed answer never leaves old marks.
  const [outbound, setOutbound] = useState<{ preview: ExportPreview; rebuild: () => FormData } | null>(null);
  const [outboundNote, setOutboundNote] = useState<string | null>(null);
  const outboundSeq = useRef(0);
  const outboundAsked = useRef<typeof assignmentMap | null>(null);
  // Card #993 P5-2 (review #7168 W3): the page owns "Download the merged file" after a Show closes
  // the dialog. It keeps the form the dialog handed it (the shown file, by the id the Show made),
  // asks what the file will change when the More menu opens, and downloads itself. Dropped with
  // the preview's own events (FM off, Live, a new file or choice in the dialog).
  const [mergeForm, setMergeForm] = useState<{ rebuild: () => FormData; fileLabel: string } | null>(null);
  const [mergeCount, setMergeCount] = useState<{ rebuild: () => FormData; cells: typeof assignmentMap; total: number } | null>(null);
  const [mergeDownloading, setMergeDownloading] = useState(false);
  const [mergeRetry, setMergeRetry] = useState<{ name: string; url: string }[]>([]);
  const mergeSeq = useRef(0);
  const mergeCountSeq = useRef(0);
  const mergeOutcome = useRef<ExportOutcome | null>(null);
  const dropMergeForm = useCallback(() => {
    mergeSeq.current++;
    mergeCountSeq.current++;
    mergeOutcome.current?.release();
    mergeOutcome.current = null;
    setMergeForm(null);
    setMergeCount(null);
    setMergeDownloading(false);
    setMergeRetry([]);
  }, []);
  useEffect(() => () => { mergeSeq.current++; mergeOutcome.current?.release(); }, []);
  useEffect(() => {
    if (showFileChanges && !liveMode) return;
    outboundSeq.current++;
    setOutbound(null);
    setOutboundNote(null);
    dropMergeForm();
  }, [showFileChanges, liveMode, dropMergeForm]);
  useEffect(() => {
    if (!outbound || !showFileChanges || liveMode) return;
    if (outboundAsked.current === assignmentMap) return; // the cells it was asked for
    const my = ++outboundSeq.current;
    const ac = new AbortController();
    const t = setTimeout(() => {
      void (async () => {
        try {
          const r = await fetch("/api/schedule/merge/export/preview", { method: "POST", body: outbound.rebuild(), signal: ac.signal });
          const b = await r.json().catch(() => null);
          if (!previewAnswerApplies(my, outboundSeq.current, showFileChangesRef.current, liveModeRef.current)) return;
          outboundAsked.current = assignmentMap;
          if (!r.ok || !b?.preview) { setOutbound(null); setOutboundNote("Could not refresh what the file will change. Show it again from Merge with a file."); return; }
          setOutbound({ preview: b.preview as ExportPreview, rebuild: outbound.rebuild });
          setOutboundNote(null);
        } catch (e) {
          if (e instanceof DOMException && e.name === "AbortError") return;
          if (!previewAnswerApplies(my, outboundSeq.current, showFileChangesRef.current, liveModeRef.current)) return;
          setOutbound(null);
          setOutboundNote("Could not refresh what the file will change. Show it again from Merge with a file.");
        }
      })();
    }, 1500);
    return () => { clearTimeout(t); ac.abort(); };
  }, [outbound, assignmentMap, showFileChanges, liveMode]);
  const outMarks = useMemo(() => (outbound && showFileChanges && !liveMode ? outboundMarks(outbound.preview) : new Map<string, string>()), [outbound, showFileChanges, liveMode]);
  // What the merged file will change, for the More menu's label: the schedule's own preview when it is
  // of this form, else asked when the menu opens (bound to the form and the cells it was asked for).
  const mergeTotal = !mergeForm ? null
    : outbound && outbound.rebuild === mergeForm.rebuild ? outbound.preview.total
    : mergeCount && mergeCount.rebuild === mergeForm.rebuild && mergeCount.cells === assignmentMap ? mergeCount.total : null;
  const askMergeCount = useCallback(async () => {
    const f = mergeForm;
    if (!f || mergeTotal !== null) return;
    const my = ++mergeCountSeq.current;
    const cells = assignmentMap;
    try {
      const r = await fetch("/api/schedule/merge/export/preview", { method: "POST", body: f.rebuild() });
      const b = await r.json().catch(() => null);
      if (my !== mergeCountSeq.current || !printMountedRef.current) return;
      if (r.ok && typeof b?.preview?.total === "number") setMergeCount({ rebuild: f.rebuild, cells, total: b.preview.total });
    } catch { /* the label just goes without the count */ }
  }, [mergeForm, mergeTotal, assignmentMap]);
  const downloadMergedHere = useCallback(async () => {
    const f = mergeForm;
    if (!f || mergeDownloading) return;
    const my = ++mergeSeq.current;
    const stale = () => my !== mergeSeq.current || !printMountedRef.current;
    setMergeDownloading(true);
    try {
      const r = await fetch("/api/schedule/merge/export", { method: "POST", body: f.rebuild() });
      if (stale()) return;
      if (!r.ok) { const b = await r.json().catch(() => null); setMergeNote(b?.error ?? `The merged file could not be made (the server answered ${r.status}).`); return; }
      const name = downloadNameOf(r.headers.get("content-disposition"), "merged schedule");
      const bytes = new Uint8Array(await r.arrayBuffer());
      const next = startDownloads([{ name, mime: r.headers.get("content-type") ?? "application/octet-stream", bytes }], browserExportEnv(), stale);
      if (next.kind !== "downloads") return;
      mergeOutcome.current?.release();
      mergeOutcome.current = next;
      setMergeRetry(next.retry);
    } catch (e) {
      if (!stale()) setMergeNote(e instanceof Error ? e.message : "The merged file could not be made.");
    } finally {
      if (!stale()) setMergeDownloading(false);
    }
  }, [mergeForm, mergeDownloading]);
  useEffect(() => { fileMarksRef.current = fileMarks; }, [fileMarks]);
  // Card #648 slice 4: the conflict panel of one cell's file changes (a click on its mark). It is
  // bound to the cell and the days it was opened for, and to its own id, so a late reply never
  // lands in another cell's panel. It shows only while that cell still has a mark, outside Live,
  // with FM on; otherwise its state is dropped (and so is a reply still on its way).
  const [filePanel, setFilePanel] = useState<{ id: number; key: string; from: string; to: string; busy: boolean; message: string | null } | null>(null);
  const filePanelRef = useRef<typeof filePanel>(null);
  const filePanelSeq = useRef(0);
  const setFilePanelState = useCallback((p: typeof filePanel) => { filePanelRef.current = p; setFilePanel(p); }, []);
  const openFilePanel = useCallback((key: string) => {
    setFilePanelState({ id: ++filePanelSeq.current, key, from: fileFrom, to: fileTo, busy: false, message: null });
  }, [fileFrom, fileTo, setFilePanelState]);
  const filePanelOpen = !!filePanel && filePanel.from === fileFrom && filePanel.to === fileTo && panelOpens({ canEdit, liveMode, showFileChanges }, fileMarks, filePanel.key);
  useEffect(() => {
    // Dropping a panel whose cell, days or mode moved on (Live, another month, FM off, mark gone).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (filePanel && !filePanelOpen) setFilePanelState(null);
  }, [filePanel, filePanelOpen, setFilePanelState]);
  useEscape(() => setFilePanelState(null));
  useEffect(() => () => { filePanelRef.current = null; }, []);
  // Card #468: shift display order, so a cell's combined request codes read in the same order
  // however the requests were entered.
  const shiftRankOf = useMemo(() => {
    const rank = new Map(shiftTypes.map((st, i) => [st.id, i]));
    return (id: string) => rank.get(id) ?? Number.MAX_SAFE_INTEGER;
  }, [shiftTypes]);

  // In Live mode the grid renders from the in-browser re-solve, not the saved
  // assignments: liveDisplayMap is the result grid as renderable cells, and
  // liveRippleSet flags every cell whose shift differs from the enter-time grid
  // (the cells the engine had to change — the "ripple").
  const liveDisplayMap = useMemo(() => {
    const m = new Map<string, AssignmentData>();
    if (!liveMode || !liveOutcome) return m;
    // Carry the real lock flags from the enter-time bundle so locked cells stay
    // locked in Live (not draggable/editable) — the engine and the re-solve hold
    // them fixed, and the UI must agree.
    const locked = new Set<string>();
    for (const a of liveInputRef.current?.existingAssignments ?? []) {
      if (a.isLocked) locked.add(`${a.staffId}:${a.date}`);
    }
    const initial = liveInitialGridRef.current;
    for (const c of liveOutcome.grid) {
      const key = `${c.staffId}:${c.date}`;
      // Preview provenance: a cell the engine changed will be written source="auto"
      // on Accept, so show Auto now (its saved "manual"/empty source is stale in the
      // what-if). Unchanged cells keep whatever provenance the saved grid has.
      const changed = initial.get(key) !== c.shiftTypeId;
      const saved = assignmentMap.get(key);
      m.set(key, {
        id: `live-${key}`,
        staffId: c.staffId,
        date: c.date,
        shiftTypeId: c.shiftTypeId,
        isLocked: locked.has(key),
        code: c.code,
        color: shiftTypeMap.get(c.shiftTypeId)?.color ?? "#6b7280",
        source: changed ? "auto" : (saved?.source ?? "auto"),
        autoMonth: changed ? null : (saved?.autoMonth ?? null),
        autoShiftTypeId: changed ? null : (saved?.autoShiftTypeId ?? null),
        updatedByName: changed ? null : (saved?.updatedByName ?? null),
        updatedAt: changed ? null : (saved?.updatedAt ?? null),
      });
    }
    return m;
  }, [liveMode, liveOutcome, shiftTypeMap, assignmentMap]);

  const liveRippleSet = useMemo(() => {
    const s = new Set<string>();
    if (!liveMode || !liveOutcome) return s;
    const initial = liveInitialGridRef.current;
    for (const c of liveOutcome.grid) {
      const k = `${c.staffId}:${c.date}`;
      if (initial.get(k) !== c.shiftTypeId) s.add(k);
    }
    return s;
  }, [liveMode, liveOutcome]);

  // In Live, the schedule-health computations (cell warnings, day staffing, PP-hours
  // totals/colors, count columns) read the LIVE grid so breaches reflect the what-if;
  // outside Live this IS the saved assignment map, so normal behavior is unchanged.
  // (Edit logic still reads assignmentMap — the SAVED state — for lock checks.)
  const effectiveAssignmentMap = (liveMode && liveOutcome) ? liveDisplayMap : assignmentMap;

  // Card #299 / #476: the printed schedule's whole input, deep-copied so later edits on screen
  // cannot reach a file being built. `live` takes the cells the Live what-if shows; otherwise
  // the saved cells. Read through a ref (set after every commit), so Print and Export always
  // get the values on screen.
  const scheduleInput = (live: boolean): ExportScheduleInput => {
    const cells = live && liveMode && liveOutcome ? [...liveDisplayMap.values()] : localAssignments;
    return structuredClone({
      staff: staff.map((p) => ({ id: p.id, initials: p.initials, employmentTypeId: p.employmentTypeId, ftePercentage: p.ftePercentage, isActive: p.isActive })),
      assignments: cells.map((a) => ({ staffId: a.staffId, date: a.date, shiftTypeId: a.shiftTypeId, code: a.code })),
      shiftTypes: shiftTypes.map((st) => ({ id: st.id, code: st.code, isOffShift: st.isOffShift, isLeave: st.isLeave, dedicatedColumn: st.dedicatedColumn, boldOnSchedule: st.boldOnSchedule, printBackgroundColor: st.printBackgroundColor })),
      payPeriods: payPeriods.map((pp) => ({ startDate: pp.startDate, endDate: pp.endDate })),
      holidays: holidays.map((h) => ({ date: h.date })),
      countColumns,
      specialColumnOrder,
      printColumnRules,
      printAggregateColumns,
      dayShading,
      printLayout,
      zone,
      weekendStartDow,
      dateFormat,
      versions: [...currentVersionMapRef.current.values()].map((v) => ({ year: v.year, month: v.month, versionNumber: v.versionNumber })),
    });
  };
  useEffect(() => { scheduleInputRef.current = scheduleInput; });

  // Reverse map for paste: UPPERCASE shift code → id (codes are unique). Lets a pasted
  // "ORC"/"x" resolve to a shift type without a server round-trip.
  const codeToId = useMemo(() => {
    const map = new Map<string, string>();
    for (const st of shiftTypes) map.set(st.code.toUpperCase(), st.id);
    return map;
  }, [shiftTypes]);


  // Request chrome (boxed border + bare letters + corner badge) surfaces the
  // original requests under the RQ overlay, scoped by `requestFilter`: "all" shows
  // every request with its outcome (approved / pending / denied), or one status in
  // isolation. The box treatment encodes the state — solid = approved, faint =
  // pending, struck rose = denied — so an approved request stays visible after
  // auto-schedule instead of silently dropping its chrome. Hard-constraint
  // violations still raise the warning dot. Keyed `${staffId}:${date}`; empty
  // cells omitted.
  // EVERY request per cell (all statuses) — the canonical, toggle-independent
  // source the hover tooltip reads, so request detail is always available even
  // when the RQ pills are hidden or status-filtered.
  const allRequestsByCell = useMemo(() => {
    const map = new Map<string, GridRequest[]>();
    if (localRequests.length === 0) return map;
    for (const date of dates) {
      for (const p of visibleStaff) {
        const rs = requestsForStaffDate(localRequests, p.id, date, { statuses: ALL_REQUEST_STATUSES });
        if (rs.length > 0) map.set(`${p.id}:${date}`, rs);
      }
    }
    return map;
  }, [localRequests, dates, visibleStaff]);

  // Visual subset honoring the active status filter (the RQ on/off toggle is
  // applied per-cell via showRequests). Derived from allRequestsByCell so the
  // grid is scanned once, not twice.
  const requestsByCell = useMemo(() => {
    const allowed = new Set(REQUEST_FILTER_STATUSES[requestFilter]);
    const map = new Map<string, GridRequest[]>();
    for (const [key, rs] of allRequestsByCell) {
      const f = rs.filter((r) => allowed.has(r.status));
      if (f.length > 0) map.set(key, f);
    }
    return map;
  }, [allRequestsByCell, requestFilter]);

  // Approved requests only — these are the ones that exert scheduling force, so
  // they're what the cell-warning checks consume (checkRequestConflict ignores
  // pending, but pre-filtering keeps the per-cell work small).
  const approvedRequests = useMemo(
    () => localRequests.filter((r) => r.status === "approved"),
    [localRequests]
  );

  // Provenance line: where this shift came from, and — when a manual edit
  // overwrote an auto cell — what the auto run had chosen.
  const sourceLine = useCallback((a: AssignmentData): string => {
    if (a.source === "auto") return "Source: Auto";
    if (a.source === "imported") return "Source: Imported";
    if (a.source === "request") return "Source: Request-placed";
    // manual (incl. auto→manual override), or legacy/local cells with no source.
    const base = a.autoShiftTypeId
      ? `Source: Auto → Manual (was ${shiftTypeMap.get(a.autoShiftTypeId)?.code ?? "?"})`
      : "Source: Manual";
    // "changed by X (date)" when the editor is known (schedule:edit viewers).
    if (a.updatedByName) {
      const on = a.updatedAt ? ` (${formatDate(parseDate(a.updatedAt.split("T")[0]), dateFormat)})` : "";
      return `${base} by ${a.updatedByName}${on}`;
    }
    return base;
  }, [shiftTypeMap, dateFormat]);

  const requestLine = useCallback((r: GridRequest): string => {
    const desc = describeRequest(r, (id) => shiftTypeMap.get(id)?.code ?? id);
    const recv = formatDate(parseDate(r.receivedAt.split("T")[0]), dateFormat);
    const status =
      r.status === "approved" ? (r.autoApproved ? "Auto-approved" : "Manually-approved")
      : r.status === "declined" ? "Manually-denied"
      : r.status === "fulfilled" ? "Fulfilled"
      : r.status === "withdrawn" ? "Withdrawn"
      : "Pending";
    // "by <name>" only for an actually-approved request (declined clears the
    // approver; pending never had one) and only when a name was resolved
    // (schedule:edit viewers). The decision date follows when known.
    const named = r.status === "approved" && r.approvedByName;
    const by = named ? ` by ${r.approvedByName}` : "";
    const on = named && r.approvedAt ? ` (${formatDate(parseDate(r.approvedAt.split("T")[0]), dateFormat)})` : "";
    // A flagged pending request says why its approval could not be honoured (card #67).
    const flagged = r.status === "pending" && r.flaggedReason ? ` — needs resolving: ${r.flaggedReason}` : "";
    return `  • ${desc} — ${status}${by}${on}${flagged}, rec'd ${recv}`;
  }, [shiftTypeMap, dateFormat]);

  // ONE tooltip for every grid cell, parallel construction in all modes:
  //   <initials> · <weekday>, <date>   (card #362)
  //   Assignment: <code | None>[ (locked)]
  //   Source: <…>                 (only when assigned)
  //   Requests:                   (only when present)
  //     • <desc> — <status>, rec'd <date>
  const cellTooltip = useCallback(
    (initials: string, date: string, a: AssignmentData | null | undefined, reqs: GridRequest[] | null | undefined): string => {
      const lines: string[] = [
        `${initials} · ${formatDateWithWeekday(parseDate(date), dateFormat)}`,
        `Assignment: ${a ? a.code : "None"}${a?.isLocked ? " (locked)" : ""}`,
      ];
      if (a) lines.push(sourceLine(a));
      if (reqs && reqs.length) {
        lines.push("Requests:");
        for (const r of reqs) lines.push(requestLine(r));
      }
      return lines.join("\n");
    },
    [dateFormat, sourceLine, requestLine],
  );

  const staffInitialsMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of staff) map.set(p.id, p.initials);
    return map;
  }, [staff]);

  const hotkeyMap = useMemo(() => {
    const map = new Map<string, ShiftType>();
    for (const st of shiftTypes) {
      if (st.hotkey) map.set(st.hotkey.toUpperCase(), st);
    }
    return map;
  }, [shiftTypes]);

  const staffMap = useMemo(() => {
    const map = new Map<string, Staff>();
    for (const p of staff) map.set(p.id, p);
    return map;
  }, [staff]);

  const overrideMap = useMemo(() => {
    const map = new Map<string, { weekday: number; weekend: number; holiday: number }>();
    for (const o of staffOverrides) {
      const weekend = o.durationHrsWeekend ?? o.durationHrs;
      // An unset holiday value mirrors the weekend resolution (legacy back-compat).
      map.set(`${o.staffId}:${o.shiftTypeId}`, {
        weekday: o.durationHrsWeekday ?? o.durationHrs,
        weekend,
        holiday: o.durationHrsHoliday ?? weekend,
      });
    }
    return map;
  }, [staffOverrides]);

  const holidaySet = useMemo(() => new Set(holidays.map((h) => h.date)), [holidays]);
  // Per-day cap for (shift, date) — Staffing Rules "Max", holiday row on holidays.
  const dayCapOf = useMemo(
    () => buildDayCapLookup(staffingReqs, holidays.map((h) => h.date)),
    [staffingReqs, holidays],
  );
  const holidayNames = useMemo(() => {
    const map = new Map<string, string>();
    for (const h of holidays) map.set(h.date, h.name);
    return map;
  }, [holidays]);

  const sortedPPs = useMemo(
    () => [...payPeriods].sort((a, b) => a.startDate.localeCompare(b.startDate)),
    [payPeriods],
  );

  function getHoursForAssignment(
    staffId: string,
    shiftTypeId: string,
    dayType: "weekday" | "weekend" | "holiday",
  ): number {
    const override = overrideMap.get(`${staffId}:${shiftTypeId}`);
    if (override !== undefined) return override[dayType];
    const st = shiftTypeMap.get(shiftTypeId);
    if (!st) return 0;
    return dayType === "holiday"
      ? st.defaultHoursHoliday
      : dayType === "weekend"
        ? st.defaultHoursWeekend
        : st.defaultHours;
  }

  function shiftCountsTowardFte(shiftTypeId: string): boolean {
    const st = shiftTypeMap.get(shiftTypeId);
    return st?.countsTowardFte ?? false;
  }

  const ppHours = useMemo(() => {
    const result = new Map<string, Map<string, number>>();
    for (const pp of sortedPPs) {
      const staffHours = new Map<string, number>();
      for (const p of visibleStaff) {
        let hours = 0;
        const cursor = new Date(parseDate(pp.startDate));
        const end = parseDate(pp.endDate);
        while (cursor <= end) {
          const dateStr = toDateStr(cursor);
          const key = `${p.id}:${dateStr}`;
          const a = effectiveAssignmentMap.get(key);
          const stId = a?.shiftTypeId;
          if (stId && shiftCountsTowardFte(stId)) {
            const dow = cursor.getDay();
            // Holiday wins over weekend (card #215: the weekend from Settings). A day type the
            // shift doesn't accrue on resolves to 0 hours, so no explicit day-type gate is needed.
            const dayType = holidaySet.has(dateStr)
              ? "holiday"
              : isWeekendDow(dow, weekendStartDow)
                ? "weekend"
                : "weekday";
            hours += getHoursForAssignment(p.id, stId, dayType);
          }
          cursor.setDate(cursor.getDate() + 1);
        }
        staffHours.set(p.id, hours);
      }
      result.set(pp.startDate, staffHours);
    }
    return result;
  }, [sortedPPs, visibleStaff, effectiveAssignmentMap, overrideMap, shiftTypeMap, weekendStartDow]);

  const followRuleMap = useMemo(() => buildFollowRuleMap(followRules ?? []), [followRules]);

  const cellWarnings = useMemo(() => {
    const map = new Map<string, Warning[]>();
    for (const date of dates) {
      for (const p of staff) {
        const a = effectiveAssignmentMap.get(`${p.id}:${date}`);
        if (!a) continue;
        const warnings = checkCellWarnings({
          staffId: p.id,
          date,
          shiftTypeId: a.shiftTypeId,
          staff: p,
          shiftTypeMap,
          assignmentMap: effectiveAssignmentMap,
          allStaff: staff,
          holidaySet,
          followRuleMap,
          scheduleRequests: approvedRequests,
        });
        if (warnings.length > 0) {
          map.set(`${p.id}:${date}`, warnings);
        }
      }
    }
    return map;
  }, [dates, staff, effectiveAssignmentMap, shiftTypeMap, holidaySet, followRuleMap, approvedRequests]);

  // Compute per-day staffing warnings
  const dayWarnings = useMemo(() => {
    const map = new Map<string, Warning[]>();
    for (const date of dates) {
      const warnings = checkDayStaffing({
        date,
        staff,
        assignmentMap: effectiveAssignmentMap,
        shiftTypeMap,
        holidaySet,
        staffingReqs,
        weekendStartDow,
      });
      if (warnings.length > 0) {
        map.set(date, warnings);
      }
    }
    // Card #210: a holiday rule whose days are held by different people. Shown on the holiday
    // (or the rule's first day on screen).
    if (holidayRuleGroups && holidayRuleGroups.length > 0) {
      const shown = new Set(dates);
      const holderOf = (d: string, stId: string): string[] =>
        staff.filter((p) => effectiveAssignmentMap.get(`${p.id}:${d}`)?.shiftTypeId === stId).map((p) => p.id);
      const label = (id: string): string => staff.find((p) => p.id === id)?.initials ?? "?";
      const codeOf = (stId: string): string => shiftTypeMap.get(stId)?.code ?? "?";
      for (const g of holidayRuleGroups) {
        const at = shown.has(g.holidayDate) ? g.holidayDate : g.slots.find((s) => shown.has(s.date))?.date;
        if (!at) continue;
        for (const message of splitGroupWarnings([g], holderOf, label, codeOf)) {
          map.set(at, [...(map.get(at) ?? []), { type: "holiday-rule", message }]);
        }
      }
    }
    return map;
  }, [dates, staff, effectiveAssignmentMap, shiftTypeMap, holidaySet, staffingReqs, holidayRuleGroups, weekendStartDow]);

  // Count columns name their shifts by id, so count the cells' shiftTypeId (saved grid and
  // Live what-if both carry it) — a renamed shift keeps counting.
  const columnCounts = useMemo(
    () => countColumnTotals(countColumns, renderDates, staff.map((p) => p.id), (pid, date) => effectiveAssignmentMap.get(`${pid}:${date}`)?.shiftTypeId),
    [renderDates, staff, effectiveAssignmentMap, countColumns],
  );

  // Shift types flagged for a dedicated column, in sort order. Each gets its own
  // column (left of the count columns) listing the initials of whoever covers
  // that shift on a given day — additive to the normal in-cell shift display.
  // Card #300: in the admin-set special-column order (the dedicated columns' relative order
  // in the full resolved order), so arrow keys and the rendered cells agree.
  const dedicatedColumns = useMemo(
    () => orderSpecialColumns({ agg: [], ded: shiftTypes.filter((st) => st.dedicatedColumn), count: [] }, specialColumnOrder).map((x) => x.col as ShiftType),
    [shiftTypes, specialColumnOrder],
  );

  // Per dedicated column: date -> initials of staff covering that shift that
  // day. Mirrors columnCounts (scans all staff so coverage shows even when a
  // staff's own column is hidden).
  const dedicatedColumnInitialsData = useMemo(() => {
    return dedicatedColumns.map((st) =>
      dedicatedColumnInitials(staff, renderDates, st.code, (pid, date) => {
        const key = `${pid}:${date}`;
        return effectiveAssignmentMap.get(key)?.code;
      }),
    );
  }, [dedicatedColumns, renderDates, staff, effectiveAssignmentMap]);

  // Print-only column model. Computes, for the printed schedule:
  //   - hiddenIds: staff whose individual column is hidden — they match no enabled
  //     print-column rule, OR they're CLAIMED by an aggregate column with
  //     suppressMembers (folded together so the grid stamps one `data-print-rule-hide`).
  //   - aggregateColumns: the configurable aggregate columns (replacing the old
  //     hardcoded "FB" column), each with per-date member initials. Only columns that
  //     have a scheduled member on an in-month day are kept (skip-empty over the
  //     PRINTED period — so the seeded default "Other" adds nothing when empty).
  // On-screen the grid still shows every staff; this only affects print. Shifts (by id)
  // are gathered from REAL assignments in the printed (in-month) dates.
  const { hiddenIds: printHiddenIds, aggColumns: printAggColumns } = useMemo(
    () =>
      computePrintColumns({
        visibleStaff,
        dates: renderDates,
        firstOfMonth,
        lastOfMonth: printLast,
        shiftTypeIdAt: (staffId, date) => assignmentMap.get(`${staffId}:${date}`)?.shiftTypeId,
        shiftTypes,
        printColumnRules,
        printAggregateColumns,
      }),
    [printColumnRules, printAggregateColumns, visibleStaff, renderDates, assignmentMap, firstOfMonth, printLast, shiftTypes],
  );

  // Card #343: the staff whose columns the grid shows. In the "printed columns only" view the
  // rule-hidden staff are left out entirely, so arrows, ranges, copy and paste only reach
  // columns you can see. The print model, alerts and hours still use every visible staff.
  const gridStaff = useMemo(
    () => (printColumnsOnly ? visibleStaff.filter((p) => !printHiddenIds.has(p.id)) : visibleStaff),
    [printColumnsOnly, visibleStaff, printHiddenIds],
  );
  // Card #648 slice 5: a file change whose person has no column on the page shows on the
  // dedicated column that carries it, else on their Other column (collapsed view), else on the
  // date row; notes (what the file shows but does not import) are display-only marks.
  const filePlaces = useMemo(() => placeFileChanges({
    marks: fileMarks,
    notes: showFileChanges && !liveMode && pendingView ? pendingView.notes : [],
    shownStaff: new Set(gridStaff.map((p) => p.id)),
    dedCols: dedicatedColumns.map((st) => st.id),
    aggCols: printColumnsOnly ? printAggColumns : [],
    initials: (id) => staff.find((p) => p.id === id)?.initials ?? "?",
    code: (id) => (id ? shiftTypeMap.get(id)?.code ?? "?" : "blank"),
    fileLabel: (id) => { const imp = pendingView?.imports.find((x) => x.id === id); return imp ? imp.fileLabel || imp.fileName : null; },
  }), [fileMarks, showFileChanges, liveMode, pendingView, gridStaff, dedicatedColumns, printColumnsOnly, printAggColumns, staff, shiftTypeMap]);
  // The list of the people whose changes one column cell or date row carries (a click on it).
  // Bound to the place and the days it was opened for; it shows while a change there still opens.
  const [fileGroup, setFileGroup] = useState<{ place: string; from: string; to: string } | null>(null);
  const fileGroupKeys = useMemo(() => {
    if (!fileGroup || fileGroup.from !== fileFrom || fileGroup.to !== fileTo) return [];
    return (filePlaces.places.get(fileGroup.place)?.keys ?? []).filter((k) => panelOpens({ canEdit, liveMode, showFileChanges }, fileMarks, k));
  }, [fileGroup, fileFrom, fileTo, filePlaces, canEdit, liveMode, showFileChanges, fileMarks]);
  const fileGroupOpen = fileGroupKeys.length > 0;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    if (fileGroup && !fileGroupOpen) setFileGroup(null);
  }, [fileGroup, fileGroupOpen]);
  useEscape(() => setFileGroup(null));
  const openFileGroup = useCallback((place: string) => {
    const keys = (filePlaces.places.get(place)?.keys ?? []).filter((k) => panelOpens({ canEdit, liveMode, showFileChanges }, fileMarks, k));
    if (keys.length === 1) openFilePanel(keys[0]);
    else if (keys.length > 1) setFileGroup({ place, from: fileFrom, to: fileTo });
  }, [filePlaces, canEdit, liveMode, showFileChanges, fileMarks, openFilePanel, fileFrom, fileTo]);
  // Card #299: any modal over the grid suppresses its keyboard and clipboard handlers (the
  // file-change list counts as the file panel).
  // Card #841: YoSched's own confirmation (file changes that break rules); a modal like the others.
  const [confirmAsk, setConfirmAsk] = useState<ConfirmAsk | null>(null);
  const confirmGate = useMemo(() => new ConfirmGate(setConfirmAsk), []);
  useEffect(() => () => confirmGate.cancel(), [confirmGate]);
  const answerConfirm = useCallback((id: number, yes: boolean) => confirmGate.answer(id, yes), [confirmGate]);
  const modalOpen = gridModalOpen({ showVersions, showAlerts, showHelp, showExport, showMerge, showIoMenu: ioMenuOpen, showFilePanel: filePanelOpen || fileGroupOpen, showConfirm: !!confirmAsk, showPairings, showMergeHistory, showFmMore: fmMoreOpen, showConnector });
  // Card #345: the last shown staff column draws the divider before the extra columns.
  const lastStaffId = gridStaff.length > 0 ? gridStaff[gridStaff.length - 1].id : null;
  // Card #343: whenever the shown staff change (an edit hides a column in this view, or the
  // view is switched), drop any focus, selection, anchor or open picker on a column that is
  // no longer shown, so no shortcut, Delete or paste can write to a hidden person. Adjusted
  // during render (React's "state from changed input" pattern), so no event ever sees a stale
  // target between the change and the next commit.
  const [prevGridStaff, setPrevGridStaff] = useState(gridStaff);
  if (prevGridStaff !== gridStaff) {
    setPrevGridStaff(gridStaff);
    const prune = pruneHiddenFocus(new Set(gridStaff.map((p) => p.id)), {
      activeCol,
      selection,
      anchorStaffId: selectionAnchor?.staffId ?? null,
      pickerStaffId: picker?.staffId ?? null,
    });
    if (prune) {
      if (prune.clearActiveCol) setActiveCol(null);
      if (prune.selection) setSelection(prune.selection);
      if (prune.clearAnchor) setSelectionAnchor(null);
      if (prune.closePicker) setPicker(null);
    }
  }
  // Card #993 P3a: after Show on schedule, the first change. On another month it waits here until
  // exactly that month is shown; another month shown first (the user moved) or Live drops it.
  const pendingJump = useRef<PendingJump | null>(null);
  // Only a shown person gets the focus (a hidden column must never be a target).
  const focusFileChange = (c: FirstChange) => {
    clearColFocus(); // an earlier selection would win over the new cell for shortcuts (review #7074)
    setActiveRow(c.date);
    if (gridStaff.some((s) => s.id === c.staffId)) setActiveCol(c.staffId);
    jumpToDate(c.date);
  };
  useEffect(() => {
    const step = jumpStep(pendingJump.current, viewKey, liveMode);
    if (step === "none") return;
    const p = pendingJump.current!;
    pendingJump.current = null;
    if (step === "jump") focusFileChange(p);
  }, [viewKey, liveMode]); // eslint-disable-line react-hooks/exhaustive-deps -- runs on arrival at a month only

  // Card #328: what the aggregate columns may take in print is what the other columns do not
  // need: the fixed columns (date block, labels, dedicated) and the equal-share staff + count
  // columns, each as wide as the longest text any of them prints this month (rule-hidden staff
  // and out-of-month days do not print, so they do not count).
  const printAutoTexts = useMemo(() => {
    const texts = new Set<string>();
    const printed = visibleStaff.filter((p) => !printHiddenIds.has(p.id));
    const inMonth = renderDates.filter((d) => d >= firstOfMonth && d <= printLast);
    for (const p of printed) {
      texts.add(p.initials);
      for (const date of inMonth) {
        const key = `${p.id}:${date}`;
        const a = liveMode ? (liveDisplayMap.get(key) ?? null) : assignmentMap.get(key);
        if (a) texts.add(a.code); // card #338: requests never print, so they need no width
      }
    }
    // Card #330: count cells print in the monospace font, so their text is measured in it too.
    const countTexts = new Set<string>();
    countColumns.forEach((col, i) => {
      countTexts.add(col.label || "#");
      for (const date of inMonth) countTexts.add(String(columnCounts[i]?.[date] ?? ""));
    });
    return { texts: [...texts, ...countTexts], staffTexts: [...texts], countTexts: [...countTexts], autoCount: printed.length + countColumns.length };
  }, [visibleStaff, printHiddenIds, renderDates, firstOfMonth, printLast, liveMode, liveDisplayMap, assignmentMap, countColumns, columnCounts]);
  // The browser measures that text in the Settings print font and size (bold, as the headers and
  // bold codes print), again once fonts finish loading (the print font loads on first use). Until
  // then the need falls back to a generous width per character (AUTO_COL_FALLBACK_CH).
  const printRootRef = useRef<HTMLDivElement | null>(null);
  const [printAutoNeedPx, setPrintAutoNeedPx] = useState<number | null>(null);
  const [printCountNeedPx, setPrintCountNeedPx] = useState<number | null>(null);
  useEffect(() => {
    const root = printRootRef.current;
    if (!root) return;
    let live = true;
    const measure = () => {
      if (!live) return;
      const probe = "position:absolute;left:-10000px;top:0;visibility:hidden;white-space:nowrap;font-size:var(--print-font-size);font-weight:700;letter-spacing:normal;";
      const span = document.createElement("span");
      const mono = document.createElement("span");
      const ruler = document.createElement("div");
      span.style.cssText = probe + "font-family:var(--print-font)";
      // Card #331: the count cells' own class (Tailwind's inline theme defines no --font-mono
      // variable, so a var() here fell back to the narrow print font).
      mono.className = "font-mono";
      mono.style.cssText = probe;
      // Card #330: a measurement taken while the printout is shrunk (zoom on the print root)
      // comes back scaled; a known-width ruler gives that factor so it is undone.
      ruler.style.cssText = "position:absolute;left:-10000px;top:0;visibility:hidden;width:100px;height:0";
      root.append(span, mono, ruler);
      const width = (el: HTMLElement) => (t: string) => { el.textContent = t; return el.getBoundingClientRect().width; };
      const zoom = ruler.getBoundingClientRect().width / 100;
      const countPx = printNeedPx([{ texts: printAutoTexts.countTexts, measure: width(mono) }], zoom);
      const px = printNeedPx([
        { texts: printAutoTexts.texts, measure: width(span) },
        { texts: printAutoTexts.countTexts, measure: width(mono) },
      ], zoom);
      span.remove(); mono.remove(); ruler.remove();
      setPrintAutoNeedPx(px);
      setPrintCountNeedPx(countPx);
    };
    measure();
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    void fonts?.ready.then(measure);
    fonts?.addEventListener?.("loadingdone", measure);
    return () => { live = false; fonts?.removeEventListener?.("loadingdone", measure); };
  }, [printAutoTexts, printLayout.fontFamily, printLayout.fontSize]);

  // Card #300: every special column (print-only aggregate, dedicated shift, count) in the
  // admin-set order. Each entry points at its column by index in its own group list, so
  // per-column data (initials, counts) stays tied to its column.
  const specialColumns = useMemo(
    () => orderSpecialColumns(
      {
        agg: printAggColumns.map((c, i) => ({ id: c.id ?? `#${i}`, i })),
        ded: dedicatedColumns.map((st, i) => ({ id: st.id, i })),
        count: countColumns.map((c, i) => ({ id: c.id ?? `#${i}`, i })),
      },
      specialColumnOrder,
    ),
    [printAggColumns, dedicatedColumns, countColumns, specialColumnOrder],
  );
  // Card #358: the staff and count columns take the spare page width in the print columns
  // view. With none shown, the table must not stretch, or the spare width lands on the
  // additional and shift columns and they show wider than set.
  const viewHasFlexCol = gridStaff.length > 0 || specialColumns.some((sc) => sc.kind === "count");

  // Card #357: the user-defined columns (additional + shift columns) print at the Settings width
  // choice. Each one's title and in-month day texts are measured in the print font (bold, the
  // widest weight they print in; shift cells also in the monospace font), then fitted to the page.
  const udPrintTexts = useMemo(() => {
    const inMonth = renderDates.filter((d) => d >= firstOfMonth && d <= printLast);
    return specialColumns.flatMap((sc) => {
      if (sc.kind === "agg") {
        const c = printAggColumns[sc.col.i];
        return [{ key: sc.key, title: c.label, texts: inMonth.map((d) => (c.initialsByDate[d] ?? []).join(", ")).filter(Boolean) }];
      }
      if (sc.kind === "ded") {
        const st = dedicatedColumns[sc.col.i];
        return [{ key: sc.key, title: st.code, texts: inMonth.map((d) => (dedicatedColumnInitialsData[sc.col.i]?.[d] ?? []).join(", ")).filter(Boolean) }];
      }
      return [];
    });
  }, [specialColumns, printAggColumns, dedicatedColumns, dedicatedColumnInitialsData, renderDates, firstOfMonth, printLast]);
  const [udMeasured, setUdMeasured] = useState<{ key: string; fitPx: number | null; titlePx: number | null }[] | null>(null);
  useEffect(() => {
    const root = printRootRef.current;
    if (!root) return;
    let live = true;
    const measure = () => {
      if (!live) return;
      const probe = "position:absolute;left:-10000px;top:0;visibility:hidden;white-space:nowrap;font-size:var(--print-font-size);font-weight:700;letter-spacing:normal;";
      const span = document.createElement("span");
      const mono = document.createElement("span");
      const ruler = document.createElement("div");
      span.style.cssText = probe + "font-family:var(--print-font)";
      mono.className = "font-mono";
      mono.style.cssText = probe;
      ruler.style.cssText = "position:absolute;left:-10000px;top:0;visibility:hidden;width:100px;height:0";
      root.append(span, mono, ruler);
      const width = (el: HTMLElement) => (t: string) => { el.textContent = t; return el.getBoundingClientRect().width; };
      const zoom = ruler.getBoundingClientRect().width / 100;
      const out = udPrintTexts.map((u) => {
        const isDed = u.key.startsWith("ded:");
        const groups = (texts: string[]) => [{ texts, measure: width(span) }, ...(isDed ? [{ texts, measure: width(mono) }] : [])];
        return { key: u.key, titlePx: printNeedPx(groups([u.title]), zoom), fitPx: printNeedPx(groups([u.title, ...u.texts]), zoom) };
      });
      span.remove(); mono.remove(); ruler.remove();
      setUdMeasured(out);
    };
    measure();
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    void fonts?.ready.then(measure);
    fonts?.addEventListener?.("loadingdone", measure);
    return () => { live = false; fonts?.removeEventListener?.("loadingdone", measure); };
  }, [udPrintTexts, printLayout.fontFamily, printLayout.fontSize]);
  const udPrint = useMemo(() => {
    const measured = new Map((udMeasured ?? []).map((m) => [m.key, m]));
    const cols: UdPrintCol[] = udPrintTexts.map((u) => ({
      key: u.key,
      titlePx: measured.get(u.key)?.titlePx ?? null,
      fitPx: measured.get(u.key)?.fitPx ?? null,
      titleCh: u.title.length,
      fitCh: Math.max(u.title.length, ...u.texts.map((t) => t.length)),
    }));
    return printUdWidthsIn(printLayout, cols, {
      reservedIn: printReservedIn(printLayout, 0),
      autoCount: printAutoTexts.autoCount,
      autoNeedPx: printAutoNeedPx,
      autoNeedCh: autoColNeedCh(printAutoTexts.texts),
    }, printedDayCount);
  }, [udMeasured, udPrintTexts, printLayout, printAutoTexts, printAutoNeedPx, printedDayCount]);
  // Card #359: Settings › Column Widths shows these, once the browser has measured the text.
  useEffect(() => {
    if (!udMeasured) return;
    saveUdWidthSnapshot(buildUdWidthSnapshot(firstOfMonth.slice(0, 7), udPrint.widths, udPrint.bestFitIn, udPrint.titleIn));
  }, [udMeasured, udPrint, firstOfMonth]);
  // Card #364: one width for all / match largest share one screen width in the print columns
  // view: each header's (and day cell's) screen text measured inside its own cell (its font),
  // plus the cell's padding and borders. Never per column, so they stay equal.
  const [udEqPx, setUdEqPx] = useState<number | null>(null);
  const udEqMode = printColumnsOnly ? printLayout.udWidth.mode : null;
  useLayoutEffect(() => {
    const root = printRootRef.current;
    if (!root || (udEqMode !== "uniform" && udEqMode !== "matchLargest")) { setUdEqPx(null); return; }
    let live = true;
    const measure = () => {
      if (!live) return;
      const need = (cell: HTMLElement) => {
        const probe = document.createElement("span");
        probe.style.cssText = "position:absolute;left:-10000px;top:0;visibility:hidden;white-space:nowrap;";
        probe.textContent = cell.textContent ?? "";
        cell.append(probe);
        const text = probe.getBoundingClientRect().width;
        probe.remove();
        const cs = getComputedStyle(cell);
        const side = ["paddingLeft", "paddingRight", "borderLeftWidth", "borderRightWidth"] as const;
        return text > 0 ? text + side.reduce((a, k) => a + (parseFloat(cs[k]) || 0), 0) : 0;
      };
      const heads = [...root.querySelectorAll<HTMLElement>("thead th[data-ud-col]")].map(need);
      const cells = udEqMode === "matchLargest" ? [...root.querySelectorAll<HTMLElement>("tbody td[data-ud-col]")].map(need) : [];
      const px = udScreenEqualPx(printLayout.udWidth, heads, cells);
      setUdEqPx((old) => (old === px ? old : px));
    };
    measure();
    const fonts = typeof document !== "undefined" ? document.fonts : undefined;
    void fonts?.ready.then(measure);
    fonts?.addEventListener?.("loadingdone", measure);
    return () => { live = false; fonts?.removeEventListener?.("loadingdone", measure); };
  }, [udEqMode, printLayout.udWidth, udPrintTexts]);
  const udColStyle = (key: string) => {
    const w = udPrint.widths.get(key);
    return w != null && Number.isFinite(w) ? ({ "--ud-col-w": `${+w.toFixed(4)}in` } as React.CSSProperties) : undefined;
  };

  // Drop column focus + selection when the visible column set may change (month
  // change / Show-all toggle), so focus and selection rectangles never point at
  // a column that gets suppressed. Done in the event handlers (not an effect) to
  // avoid setState-in-effect cascades.
  function clearColFocus() {
    setActiveCol(null);
    setActiveDedCol(null);
    setSelection(new Set());
    setSelectionAnchor(null);
    // Also drop any dedicated-column selection: its dates belong to the old month, so
    // leaving it set would give stale copy precedence over staff copy after navigation.
    setDedSelection(null);
    dedAnchorRef.current = null;
  }

  // Card #343: the column set changes, so drop column focus + selection first (as month
  // change and Show-all do), then remember the choice.
  const togglePrintColumnsOnly = () => {
    const next = !printColumnsOnly;
    clearColFocus();
    setPrintColumnsOnly(next);
    try { schedSet(localStorage, "yosched:printColumnsOnly", String(next)); } catch { /* private mode / quota */ }
  };

  function prevMonth() {
    clearColFocus();
    if (viewMonth === 0) {
      setViewYear((y) => y - 1);
      setViewMonth(11);
    } else {
      setViewMonth((m) => m - 1);
    }
  }

  function nextMonth() {
    clearColFocus();
    if (viewMonth === 11) {
      setViewYear((y) => y + 1);
      setViewMonth(0);
    } else {
      setViewMonth((m) => m + 1);
    }
  }

  function goToFileChange(first: FirstChange) {
    const plan = planJump(first, viewKey);
    if (plan.kind === "here") {
      pendingJump.current = null;
      focusFileChange(first);
      return;
    }
    clearColFocus();
    pendingJump.current = { ...first, key: plan.key };
    setViewYear(plan.year);
    setViewMonth(plan.month);
  }

  function goToday() {
    clearColFocus();
    setViewYear(todayDate.getFullYear());
    setViewMonth(todayDate.getMonth());
  }

  // Any path that moves focus into a STAFF column must drop dedicated active/selection
  // state, upholding the one-active-kind invariant (so right-click, the header click,
  // clicks and drags can never leave a stale dedicated cell highlighted/active).
  function clearDedFocus() {
    setActiveDedCol(null);
    setDedSelection(null);
    dedAnchorRef.current = null;
  }

  function handleCellClick(staffId: string, date: string, e: React.MouseEvent) {
    clearDedFocus(); // staff interaction always clears dedicated active/selection
    setActiveRow(date);
    setActiveCol(staffId);
    if (!canEdit) return;
    const existing = assignmentMap.get(`${staffId}:${date}`);
    if (existing?.isLocked) return;

    const cellKey = `${staffId}:${date}`;

    if (e.shiftKey) {
      if (dragSelectMoved.current) { dragSelectMoved.current = false; return; }
      // Shift+click: rectangular range select from anchor
      if (selectionAnchor) {
        setSelection(computeRectSelection(selectionAnchor, { staffId, date }));
      } else {
        setSelection(new Set([cellKey]));
        setSelectionAnchor({ staffId, date });
      }
      return;
    }

    if (e.ctrlKey || e.metaKey) {
      // Ctrl/Cmd+click: toggle cell in selection, no picker
      setSelection((prev) => {
        const next = new Set(prev);
        if (next.has(cellKey)) {
          next.delete(cellKey);
        } else {
          const firstKey = [...next][0];
          if (firstKey) {
            const existingStaff = firstKey.split(":")[0];
            if (existingStaff !== staffId) {
              return new Set([cellKey]);
            }
          }
          next.add(cellKey);
        }
        return next;
      });
      if (!selectionAnchor) setSelectionAnchor({ staffId, date });
      return;
    }

    // Plain click on a selected cell — open picker, keep selection
    if (selection.size > 0 && selection.has(cellKey)) {
      const pos = pickerPositionForCell(staffId, date);
      setPicker({ staffId, date, ...pos });
      return;
    }

    // Plain click on non-selected cell — select it, no picker
    setSelection(new Set());
    setSelectionAnchor({ staffId, date });
    setPicker(null);
  }

  function pickerPositionForCell(staffId: string, date: string): { x: number; y: number } {
    const el = document.querySelector(`[data-cell="${staffId}:${date}"]`);
    if (el) {
      const rect = el.getBoundingClientRect();
      return { x: rect.right, y: rect.bottom };
    }
    return { x: 200, y: 200 };
  }

  function handleCellContextMenu(staffId: string, date: string, e: React.MouseEvent) {
    e.preventDefault();
    if (!canEdit) return;
    const existing = assignmentMap.get(`${staffId}:${date}`);
    // A locked assignment blocks the Assign tab, but requests are independent of
    // the lock — so in request mode the picker still opens (on its Request tab).
    if (existing?.isLocked && !requestMode) return;
    clearDedFocus(); // right-click focuses a staff cell — drop dedicated active/selection
    setActiveRow(date);
    setActiveCol(staffId);
    const cellKey = `${staffId}:${date}`;
    if (selection.size === 0 || !selection.has(cellKey)) {
      setSelection(new Set());
      setSelectionAnchor({ staffId, date });
    }
    const pos = pickerPositionForCell(staffId, date);
    setPicker({ staffId, date, ...pos });
  }

  function computeRectSelection(anchor: { staffId: string; date: string }, target: { staffId: string; date: string }): Set<string> {
    const aDateIdx = dates.indexOf(anchor.date);
    const tDateIdx = dates.indexOf(target.date);
    const aProvIdx = gridStaff.findIndex((p) => p.id === anchor.staffId);
    const tProvIdx = gridStaff.findIndex((p) => p.id === target.staffId);
    if (aDateIdx === -1 || tDateIdx === -1 || aProvIdx === -1 || tProvIdx === -1) return new Set();
    const dStart = Math.min(aDateIdx, tDateIdx);
    const dEnd = Math.max(aDateIdx, tDateIdx);
    const pStart = Math.min(aProvIdx, tProvIdx);
    const pEnd = Math.max(aProvIdx, tProvIdx);
    const sel = new Set<string>();
    for (let di = dStart; di <= dEnd; di++) {
      for (let pi = pStart; pi <= pEnd; pi++) {
        const k = `${gridStaff[pi].id}:${dates[di]}`;
        if (!assignmentMap.get(k)?.isLocked) sel.add(k);
      }
    }
    return sel;
  }
  computeRectRef.current = computeRectSelection;

  function handleCellMouseDown(staffId: string, date: string, e: React.MouseEvent) {
    if (!canEdit || e.button !== 0 || !e.shiftKey) return;
    e.preventDefault();
    clearDedFocus(); // staff drag-select clears dedicated active/selection
    dragSelecting.current = true;
    dragSelectMoved.current = false;
    dragDownPoint.current = { x: e.clientX, y: e.clientY };
    dragDownCell.current = { staffId, date };
    dragBeyondSlop.current = false;
    const anchor = selectionAnchor ?? { staffId, date };
    dragSelectAnchor.current = anchor;
    setSelection(computeRectSelection(anchor, { staffId, date }));
    if (!selectionAnchor) setSelectionAnchor({ staffId, date });
    setActiveRow(date);
    setActiveCol(staffId);
    setPicker(null);
  }

  function handleCellMouseEnter(staffId: string, date: string) {
    if (!dragSelecting.current || !dragSelectAnchor.current) return;
    dragSelectMoved.current = true;
    const sel = computeRectSelection(dragSelectAnchor.current, { staffId, date });
    setSelection(sel);
    setActiveRow(date);
    setActiveCol(staffId);
  }

  // ----- Dedicated-column (ICU/CARD) cell interaction — parity with staff cells -----
  // A dedicated cell holds a day's ROSTER (initials of everyone covering that shift),
  // not a single shift code, but it now behaves like a staff cell: a click selects it
  // and makes it the active cell; clicking the already-active cell opens the inline
  // editor; shift+click / shift+drag select a contiguous date range within ONE column.
  const dedReqModeHint = "Dedicated edits set assignments — exit request mode (press /) first.";

  // The roster initials shown in a dedicated cell — the SAME source the cell renders,
  // so the editor prefills exactly what is on screen.
  function dedRosterInitials(shiftTypeId: string, date: string): string[] {
    const di = dedicatedColumns.findIndex((s) => s.id === shiftTypeId);
    return di >= 0 ? (dedicatedColumnInitialsData[di]?.[date] ?? []) : [];
  }

  // Open the inline initials editor for one dedicated cell. Like staff assignment edits
  // and paste, this is blocked in request mode — which must never create firm assignment
  // changes — and surfaces a hint instead.
  function openDedEditor(shiftTypeId: string, date: string) {
    if (!canEdit) return;
    if (requestMode) { setPasteToast(dedReqModeHint); return; }
    setDedEditValue(dedRosterInitials(shiftTypeId, date).join(", "));
    setDedEdit({ shiftTypeId, date });
  }

  // Delete-key clear: empties a dedicated cell's roster via the entry path (empty value
  // removes everyone currently holding this shift that day; locked cells are preserved
  // by handleDedicatedEntry). Request-mode gated.
  function clearDedRoster(shiftTypeId: string, date: string) {
    if (!canEdit) return;
    if (requestMode) { setPasteToast(dedReqModeHint); return; }
    void handleDedicatedEntry(shiftTypeId, date, "");
  }

  // Make a dedicated cell the active cell, dropping all staff focus (one-active-kind
  // invariant) and any prior dedicated range.
  function focusDedCell(shiftTypeId: string, date: string) {
    setActiveCol(null);
    setSelection(new Set());
    setSelectionAnchor(null);
    setActiveDedCol(shiftTypeId);
    setActiveRow(date);
  }

  function handleDedCellClick(shiftTypeId: string, date: string, e: React.MouseEvent) {
    setTooltip(null);
    if (e.shiftKey) {
      // A drag already set the range — ignore the trailing click (mirrors staff).
      if (dedDragMoved.current) { dedDragMoved.current = false; return; }
      // Shift+click: extend a date range within THIS column from the anchor, but only
      // when the anchor is in the same column and still in the visible month; otherwise
      // start a fresh single-cell selection.
      const anchor = dedAnchorRef.current;
      const ia = anchor && anchor.shiftTypeId === shiftTypeId ? dates.indexOf(anchor.date) : -1;
      const ib = dates.indexOf(date);
      if (ia >= 0 && ib >= 0) {
        const [lo, hi] = ia <= ib ? [ia, ib] : [ib, ia];
        setDedSelection({ shiftTypeId, dates: dates.slice(lo, hi + 1) });
      } else {
        dedAnchorRef.current = { shiftTypeId, date };
        setDedSelection({ shiftTypeId, dates: [date] });
      }
      focusDedCell(shiftTypeId, date);
      return;
    }
    // Plain click on the already-active single cell → open the editor (the chosen
    // "click the selected cell to edit" trigger).
    if (activeDedCol === shiftTypeId && activeRow === date && !(dedSelection && dedSelection.dates.length > 1)) {
      openDedEditor(shiftTypeId, date);
      return;
    }
    // Plain click elsewhere → select it (no editor). Available to viewers too.
    focusDedCell(shiftTypeId, date);
    dedAnchorRef.current = { shiftTypeId, date };
    setDedSelection(null);
  }

  function handleDedCellMouseDown(shiftTypeId: string, date: string, e: React.MouseEvent) {
    if (e.button !== 0 || !e.shiftKey) return;
    // Suppress the browser's native text selection (the "extraneous page highlight" bug)
    // and begin an in-column drag range-select.
    e.preventDefault();
    dedDragging.current = true;
    dedDragMoved.current = false;
    dedDownPoint.current = { x: e.clientX, y: e.clientY };
    dedDownCell.current = { shiftTypeId, date };
    dedBeyondSlop.current = false;
    const anchor = dedAnchorRef.current && dedAnchorRef.current.shiftTypeId === shiftTypeId
      ? dedAnchorRef.current
      : { shiftTypeId, date };
    dedAnchorRef.current = anchor;
    const ia = dates.indexOf(anchor.date);
    const ib = dates.indexOf(date);
    if (ia >= 0 && ib >= 0) {
      const [lo, hi] = ia <= ib ? [ia, ib] : [ib, ia];
      setDedSelection({ shiftTypeId, dates: dates.slice(lo, hi + 1) });
    }
    focusDedCell(shiftTypeId, date);
  }

  function handleDedCellMouseEnter(shiftTypeId: string, date: string) {
    if (!dedDragging.current) return;
    const anchor = dedAnchorRef.current;
    if (!anchor || anchor.shiftTypeId !== shiftTypeId) return;
    dedDragMoved.current = true;
    const ia = dates.indexOf(anchor.date);
    const ib = dates.indexOf(date);
    if (ia < 0 || ib < 0) return;
    const [lo, hi] = ia <= ib ? [ia, ib] : [ib, ia];
    setDedSelection({ shiftTypeId, dates: dates.slice(lo, hi + 1) });
    setActiveDedCol(shiftTypeId);
    setActiveRow(date);
  }

  // Once the pointer travels past SHIFT_CLICK_SLOP from the press point, the gesture
  // is a real drag; below that it stays a click (see the SHIFT_CLICK_SLOP comment).
  useEffect(() => {
    function onMove(e: MouseEvent) {
      if (dragSelecting.current && dragDownPoint.current) {
        const dx = e.clientX - dragDownPoint.current.x, dy = e.clientY - dragDownPoint.current.y;
        if (dx * dx + dy * dy > SHIFT_CLICK_SLOP * SHIFT_CLICK_SLOP) dragBeyondSlop.current = true;
      }
      if (dedDragging.current && dedDownPoint.current) {
        const dx = e.clientX - dedDownPoint.current.x, dy = e.clientY - dedDownPoint.current.y;
        if (dx * dx + dy * dy > SHIFT_CLICK_SLOP * SHIFT_CLICK_SLOP) dedBeyondSlop.current = true;
      }
    }
    document.addEventListener("mousemove", onMove);
    return () => document.removeEventListener("mousemove", onMove);
  }, []);

  useEffect(() => {
    function onMouseUp(e: MouseEvent) {
      const releasedCell = (e.target as HTMLElement | null)?.closest?.("[data-cell]") as HTMLElement | null;
      const releasedKey = releasedCell?.dataset.cell ?? null;
      // Staff shift+click finalize: endpoint = the pressed cell when the press didn't
      // travel past slop OR was released back on the pressed cell (skid out-and-back).
      if (dragSelecting.current && dragSelectAnchor.current && dragDownCell.current) {
        const down = dragDownCell.current;
        const releasedOnDown = releasedKey === `${down.staffId}:${down.date}`;
        if (!dragBeyondSlop.current || releasedOnDown) {
          const rect = computeRectRef.current?.(dragSelectAnchor.current, down);
          if (rect) { setSelection(rect); dragSelectMoved.current = false; }
        }
      }
      // Dedicated-column shift+click finalize (same rule, single-column date range).
      if (dedDragging.current && dedDownCell.current) {
        const down = dedDownCell.current;
        const releasedOnDown = releasedKey === `ded-${down.shiftTypeId}:${down.date}`;
        if (!dedBeyondSlop.current || releasedOnDown) {
          const anchor = dedAnchorRef.current && dedAnchorRef.current.shiftTypeId === down.shiftTypeId
            ? dedAnchorRef.current
            : down;
          const ia = dates.indexOf(anchor.date), ib = dates.indexOf(down.date);
          if (ia >= 0 && ib >= 0) {
            const [lo, hi] = ia <= ib ? [ia, ib] : [ib, ia];
            setDedSelection({ shiftTypeId: down.shiftTypeId, dates: dates.slice(lo, hi + 1) });
            dedDragMoved.current = false;
          }
        }
      }
      dragSelecting.current = false;
      dedDragging.current = false;
    }
    document.addEventListener("mouseup", onMouseUp);
    return () => document.removeEventListener("mouseup", onMouseUp);
  }, [dates]);

  useEffect(() => {
    if (!showMonthPicker) return;
    function onClick(e: MouseEvent) {
      if (monthPickerRef.current && !monthPickerRef.current.contains(e.target as Node)) {
        setShowMonthPicker(false);
      }
    }
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, [showMonthPicker]);

  // Assignment ops keep their original call sites; wrap them as an entry so the
  // 7 existing pushUndo() callers are untouched.
  function pushUndo(ops: UndoOp[]) {
    pushUndoEntry({ kind: "assignment", ops });
  }
  function pushUndoEntry(entry: UndoEntry) {
    undoStack.current.push(entry);
    redoStack.current = [];
  }

  async function applyAssignment(staffId: string, date: string, assignment: AssignmentData | null) {
    if (liveMode) return; // hard guard: no persisted assignment writes during a Live sandbox
    setSaving(`${staffId}:${date}`);
    if (assignment) {
      setLocalAssignments((prev) => {
        const filtered = prev.filter((a) => !(a.staffId === staffId && a.date === date));
        return [...filtered, assignment];
      });
      try {
        const res = await fetch("/api/assignments", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ staffId, date, shiftTypeId: assignment.shiftTypeId }),
        });
        const { requestChanges, ...saved } = await res.json();
        setLocalAssignments((prev) =>
          prev.map((a) => (a.staffId === staffId && a.date === date ? saved : a)),
        );
        applyRequestDelta({ requests: requestChanges });
      } catch { /* optimistic stays */ }
    } else {
      setLocalAssignments((prev) =>
        prev.filter((a) => !(a.staffId === staffId && a.date === date)),
      );
      try {
        const res = await fetch("/api/assignments", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ staffId, date }),
        });
        const data = await res.json().catch(() => null);
        applyRequestDelta({ requests: data?.requestChanges });
      } catch { /* optimistic stays */ }
    }
    setSaving(null);
  }


  // Reverse dedicated-column entry: parse initials typed into a dedicated column's
  // cell and assign that shift to the named staff for the date (the inverse of the
  // normal "assign ICU → initials appear in the ICU column" flow). Additions assign
  // the shift; initials removed from the cell delete that staff's assignment ONLY
  // when it is this dedicated shift. Conflicts (a different, unlocked real shift)
  // ask Replace/Skip per cell; locked cells are never touched.
  async function handleDedicatedEntry(shiftTypeId: string, date: string, raw: string) {
    if (liveMode) return; // dedicated-column entry in Live is a later sub-slice
    const st = shiftTypeMap.get(shiftTypeId);
    if (!st) return;

    const { resolved, unknown } = resolveInitials(raw, staff);
    if (unknown.length > 0) {
      window.alert(`Unknown initials (no matching staff): ${unknown.join(", ")}`);
    }

    // The dedicated cell holds the FULL roster for the date, so the typed initials
    // are the intended holders. Refuse the whole entry if it names more than the
    // shift's per-day cap allows (e.g. two names in a max-one ICU/CARD column),
    // anchoring the same red-border + popover on the first over-cap staff's cell.
    const dedicatedCap = dayCapOf(shiftTypeId, date);
    if (dedicatedCap != null && resolved.length > dedicatedCap) {
      const over = resolved[dedicatedCap];
      setLiveReject([]);
      showRejectAt([{ staffId: over.id, date, shiftTypeId, reason: "day-full" }]);
      return;
    }

    const resolvedIds = new Set(resolved.map((r) => r.id));

    // Who currently holds this dedicated shift on this date (REAL assignments only).
    const currentIds = new Set<string>();
    for (const p of staff) {
      if (assignmentMap.get(`${p.id}:${date}`)?.code === st.code) currentIds.add(p.id);
    }

    const initialsOf = (id: string) => staff.find((p) => p.id === id)?.initials ?? id;
    const dayLabel = formatDate(parseDate(date), dateFormat);

    // Dedicated-column entry is a ROSTER edit: the typed initials are the intended
    // full holder set. Apply it ATOMICALLY — PRE-FLIGHT every add and removal with
    // NO mutations first, and abort the WHOLE entry (no changes) if it can't be
    // realized exactly as typed. This prevents data loss: with a per-day cap, a
    // naive "remove old then add new" would delete the old holder even when the new
    // add is then refused (locked target, a cancelled replace prompt, or the cap),
    // blanking the cell. All-or-nothing avoids that and any half-applied roster.
    const additions = resolved.filter((r) => !currentIds.has(r.id));
    const removalIds = [...currentIds].filter((id) => !resolvedIds.has(id));

    // Validate removals: a current holder we must drop has to be unlocked.
    const blockedRemovals: string[] = [];
    for (const id of removalIds) {
      const existing = assignmentMap.get(`${id}:${date}`) ?? null;
      if (!existing || existing.code !== st.code) continue; // already gone / different shift
      if (existing.isLocked) blockedRemovals.push(initialsOf(id));
    }

    // Validate additions: target must be unlocked; a different existing shift needs
    // an explicit replace confirmation (gathered up front, before any write).
    const plannedAdds: { id: string; existing: AssignmentData | null }[] = [];
    const blockedAdds: string[] = [];
    let cancelled = false;
    for (const r of additions) {
      const existing = assignmentMap.get(`${r.id}:${date}`) ?? null;
      if (existing?.isLocked) { blockedAdds.push(initialsOf(r.id)); continue; }
      if (existing && existing.code !== st.code) {
        const ok = window.confirm(`${initialsOf(r.id)} already has ${existing.code} on ${dayLabel}. Replace with ${st.code}?`);
        if (!ok) { cancelled = true; break; }
      }
      plannedAdds.push({ id: r.id, existing });
    }

    // Abort the whole edit if it can't be realized exactly — no holder is deleted
    // unless every intended holder can be placed.
    if (cancelled) return; // user backed out of a replace → make no changes
    if (blockedRemovals.length > 0 || blockedAdds.length > 0) {
      const who = [...blockedAdds, ...blockedRemovals].join(", ");
      window.alert(`Locked assignment(s) for ${who} on ${dayLabel} — no changes made.`);
      return;
    }

    const addStaffIds = plannedAdds.map((p) => p.id);
    if (addStaffIds.length === 0 && removalIds.length === 0) return; // typed == current

    // Apply the whole roster edit ATOMICALLY via one transactional request, so a
    // mid-write failure can never leave the column half-applied (old holder gone,
    // replacement not written). Mirrors the dedicated-paste optimistic/reconcile.
    const involvedKeys = new Set([...addStaffIds, ...removalIds].map((id) => `${id}:${date}`));
    const prevByKey = new Map<string, AssignmentData | null>();
    for (const k of involvedKeys) prevByKey.set(k, assignmentMap.get(k) ?? null);

    setLocalAssignments((prev) => {
      const next = prev.filter((a) => !involvedKeys.has(`${a.staffId}:${a.date}`));
      for (const id of addStaffIds) {
        next.push({ id: `temp-${id}:${date}`, staffId: id, date, shiftTypeId, isLocked: false, code: st.code, color: st.color });
      }
      return next;
    });
    setSaving(`ded-${shiftTypeId}:${date}`);

    try {
      const res = await fetch("/api/assignments/dedicated-entry", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ shiftTypeId, date, addStaffIds, removeStaffIds: removalIds }),
      });
      if (!res.ok) throw await rejectionError(res);
      const { applied, cleared, requestChanges } = (await res.json()) as {
        applied: AssignmentData[]; cleared: { staffId: string; date: string }[]; requestChanges?: AffectedDelta["requests"];
      };
      const appliedKeys = new Set(applied.map((a) => `${a.staffId}:${a.date}`));
      const clearedKeys = new Set(cleared.map((c) => `${c.staffId}:${c.date}`));
      setLocalAssignments((prev) => {
        const next = prev.filter((a) => !involvedKeys.has(`${a.staffId}:${a.date}`)).concat(applied);
        // Restore prior for any involved cell the server neither applied nor cleared.
        for (const k of involvedKeys) {
          if (!appliedKeys.has(k) && !clearedKeys.has(k)) {
            const prior = prevByKey.get(k);
            if (prior) next.push(prior);
          }
        }
        return next;
      });
      const ops: UndoOp[] = [];
      for (const a of applied) ops.push({ staffId: a.staffId, date: a.date, prev: prevByKey.get(`${a.staffId}:${a.date}`) ?? null, next: a });
      for (const c of cleared) ops.push({ staffId: c.staffId, date: c.date, prev: prevByKey.get(`${c.staffId}:${c.date}`) ?? null, next: null });
      if (ops.length > 0) pushUndo(ops);
      applyRequestDelta({ requests: requestChanges });
    } catch (err) {
      // Atomic route → nothing persisted on failure. Revert every involved cell.
      setLocalAssignments((prev) => {
        const next = prev.filter((a) => !involvedKeys.has(`${a.staffId}:${a.date}`));
        for (const prior of prevByKey.values()) if (prior) next.push(prior);
        return next;
      });
      if ((err as RejectionError)?.dayFull) {
        const anchor = addStaffIds[0] ?? removalIds[0];
        showRejectAt([{ staffId: anchor, date, shiftTypeId, reason: "day-full" }], (err as RejectionError).serverText);
      } else if ((err as RejectionError)?.busy) {
        setPasteToast((err as Error).message);
      } else {
        window.alert(`Couldn't update ${st.code} on ${dayLabel} — no changes made.`);
      }
    } finally {
      setSaving(null);
    }
  }

  // Optimistically drop / re-add requests in local state, then persist. Best-
  // effort like the assignment undo path; a failed call surfaces a message.
  async function deleteRequestsForUndo(snapshots: RequestSnapshot[]) {
    setLocalRequests((prev) => prev.filter((r) => !snapshots.some((s) => s.id === r.id)));
    const results = await Promise.all(
      snapshots.map((s) => fetch(`/api/requests/${s.id}`, { method: "DELETE" }).then((r) => r.ok).catch(() => false)),
    );
    if (results.some((ok) => !ok)) setRequestError("Some requests could not be removed during undo/redo.");
  }
  async function restoreRequestsForUndo(snapshots: RequestSnapshot[]) {
    setLocalRequests((prev) => [
      ...snapshots.map((s): GridRequest => ({
        id: s.id, staffId: s.staffId, startDate: s.startDate, endDate: s.endDate,
        kind: s.kind, shiftTypeIds: s.shiftTypeIds, leaveShiftTypeId: s.leaveShiftTypeId,
        strength: s.strength, status: s.status, receivedAt: s.receivedAt,
        source: s.source, notes: s.notes, offStrategyOrder: s.offStrategyOrder,
      })),
      ...prev,
    ]);
    // The restore answers with the authoritative window (card #67): the recreated row's
    // status (an approved request whose shift could not be legally re-placed comes back
    // PENDING and flagged), the requests it co-approved, and every cell the placement
    // and its ripple wrote — other staff's cells included.
    const results = await Promise.all(
      snapshots.map((s) =>
        fetch(`/api/requests/${s.id}/restore`, {
          method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(s),
        }).then(async (r) => {
          if (!r.ok) return false;
          const body = await r.json().catch(() => null) as { status?: RequestStatus; flagged?: boolean; flaggedReason?: string | null; affected?: AffectedDelta } | null;
          applyRequestDelta(body?.affected);
          if (body?.status) {
            setLocalRequests((prev) => prev.map((x) => (x.id === s.id ? { ...x, status: body.status!, flaggedReason: body.flagged ? body.flaggedReason ?? null : null } : x)));
          }
          if (body?.flagged) setRequestError(requestFlaggedText(1, body.flaggedReason ?? undefined));
          return true;
        }).catch(() => false),
      ),
    );
    if (results.some((ok) => !ok)) setRequestError("Some requests could not be restored during undo/redo.");
  }

  // Apply the authoritative "affected window" a request status change returns:
  // overlapping pending/approved requests (incl. co-approved neighbours) and the
  // current assignment on each covered cell. Replaces local state for that
  // window so the grid always matches the server.
  type AffectedDelta = {
    // approvedByName/approvedAt are present from the PATCH route (schedule:edit);
    // the assignment-write sync deltas omit them (name shows on next load instead).
    requests?: { id: string; status: RequestStatus; autoApproved: boolean; approvedByName?: string | null; approvedAt?: string | null; flaggedReason?: string | null }[];
    cells?: { staffId: string; date: string; assignment: { id: string; shiftTypeId: string; isLocked: boolean } | null }[];
  };
  function applyRequestDelta(affected?: AffectedDelta) {
    if (!affected) return;
    if (affected.requests?.length) {
      // Carry autoApproved too — a sync auto-approval (e.g. accepting an
      // auto-generated schedule) flips a pending request to approved AND sets
      // autoApproved=true; without it the row kept its old false and mislabeled
      // as "Manually-approved".
      const m = new Map(affected.requests.map((r) => [r.id, r]));
      setLocalRequests((prev) => prev.map((r) => {
        const d = m.get(r.id);
        if (!d) return r;
        // Always take the delta's approver fields so an explicit clear (a revert
        // sends approvedByName=null) wipes the stale name instead of keeping it.
        // The assignment-write sync path omits them → null here, and the real name
        // is re-resolved on the next load / requests refetch.
        return {
          ...r,
          status: d.status,
          autoApproved: d.autoApproved,
          approvedByName: d.approvedByName ?? null,
          approvedAt: d.approvedAt ?? null,
          flaggedReason: d.flaggedReason ?? null,
        };
      }));
    }
    if (affected.cells?.length) {
      setLocalAssignments((prev) => {
        let next = prev;
        for (const c of affected.cells!) {
          next = next.filter((a) => !(a.staffId === c.staffId && a.date === c.date));
          if (c.assignment) {
            const st = shiftTypeMap.get(c.assignment.shiftTypeId);
            next = [...next, { id: c.assignment.id, staffId: c.staffId, date: c.date, shiftTypeId: c.assignment.shiftTypeId, isLocked: c.assignment.isLocked, code: st?.code ?? "?", color: st?.color ?? "#6b7280" }];
          }
        }
        return next;
      });
    }
  }

  // PATCH one request's status and apply the affected window it returns. The
  // explicit row's status is set by the caller (a terminal status like declined
  // drops out of the returned window). Returns ok + http status (409 = busy retry).
  // `flagged` (card #67): the approval could not be honoured without breaking a hard
  // rule — the request stayed PENDING with `flaggedReason`, and nothing was placed.
  // `undoApproval` (card #70): this PATCH is the Undo of an approval — the server also puts back
  // the other staff the approval moved, if nothing changed since and no rule would break.
  async function patchRequestStatus(id: string, status: RequestStatus, opts: { undoApproval?: boolean } = {}): Promise<{ ok: boolean; httpStatus: number; refusal?: RequestRefusal; refusalText?: string; status?: RequestStatus; affected?: AffectedDelta; stillScheduled?: { date: string; code: string }[]; flagged?: boolean; flaggedReason?: string | null; rippleRestored?: boolean; rippleReason?: string | null }> {
    try {
      const res = await fetch(`/api/requests/${id}`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(opts.undoApproval ? { status, undoApproval: true } : { status }),
      });
      if (res.ok) {
        const body = await res.json();
        const affected = body?.affected as AffectedDelta | undefined;
        applyRequestDelta(affected);
        return {
          // Card #998: the request's status as the server wrote it (a flagged approval: pending).
          status: isRequestStatus(body?.status) ? body.status : undefined,
          ok: true, httpStatus: res.status, affected, stillScheduled: body?.stillScheduled, flagged: body?.flagged === true, flaggedReason: body?.flaggedReason ?? null,
          rippleRestored: typeof body?.rippleRestored === "boolean" ? body.rippleRestored : undefined,
          rippleReason: typeof body?.rippleReason === "string" ? body.rippleReason : null,
        };
      }
      // The only 409 left is (card #65) a wait that timed out behind another save — the
      // busy sentence is shown and the client retries.
      const body = await res.json().catch(() => null);
      return { ok: false, httpStatus: res.status, refusal: classifyRequestRefusal(res.status, body), refusalText: typeof body?.error === "string" ? body.error : undefined };
    } catch {
      return { ok: false, httpStatus: 0, refusal: "other" };
    }
  }

  async function handleUndo() {
    if (liveMode) return; // Live has its own sandbox revert/advance in the banner
    const entry = undoStack.current.pop();
    if (!entry) return;
    redoStack.current.push(entry);
    if (entry.kind === "assignment") {
      await Promise.all(entry.ops.map((op) => applyAssignment(op.staffId, op.date, op.prev)));
    } else if (entry.kind === "request-create") {
      await deleteRequestsForUndo(entry.snapshots); // undo a create = delete the requests
    } else if (entry.kind === "request-delete") {
      await restoreRequestsForUndo(entry.snapshots); // undo a delete = restore them (same ids)
    } else if (entry.kind === "request-status") {
      // Single, non-cascading change → revert with one PATCH; the affected
      // window restores its placement.
      setLocalRequests((prev) => prev.map((r) => (r.id === entry.item.id ? { ...r, status: entry.item.from } : r)));
      const r = await patchRequestStatus(entry.item.id, entry.item.from, { undoApproval: entry.item.to === "approved" });
      if (!r.ok) setRequestError(r.httpStatus === 409 && r.refusalText ? r.refusalText : "The request approval could not be reverted during undo.");
      else if (r.rippleRestored === false && r.rippleReason) setRequestError(`Undone — ${r.rippleReason}.`);
    } else if (entry.kind === "request-status-multi") {
      // Revert the whole change set: PATCH each request back to its `from` status,
      // SEQUENTIALLY so each reconcile settles before the next (releasing placed
      // shifts and cascading the un-approval converge to the correct end state).
      const fromMap = new Map(entry.items.map((it) => [it.id, it.from]));
      setLocalRequests((prev) => prev.map((r) => (fromMap.has(r.id) ? { ...r, status: fromMap.get(r.id)! } : r)));
      // Card #70: newest change first, so each approval's ripple is put back onto the grid it left.
      let failed = 0;
      const kept: string[] = [];
      for (const it of undoOrder(entry.items)) {
        const r = await patchRequestStatus(it.id, it.from, { undoApproval: it.to === "approved" });
        if (!r.ok) failed++;
        else if (r.rippleRestored === false && r.rippleReason) kept.push(r.rippleReason);
      }
      if (failed > 0) setRequestError(`${failed} request(s) couldn't be reverted during undo.`);
      else if (kept.length > 0) setRequestError(`Undone — ${kept[0]}${kept.length > 1 ? ` (and ${kept.length - 1} more)` : ""}.`);
    }
  }

  async function handleRedo() {
    if (liveMode) return; // Live has its own sandbox revert/advance in the banner
    const entry = redoStack.current.pop();
    if (!entry) return;
    undoStack.current.push(entry);
    if (entry.kind === "assignment") {
      await Promise.all(entry.ops.map((op) => applyAssignment(op.staffId, op.date, op.next)));
    } else if (entry.kind === "request-create") {
      await restoreRequestsForUndo(entry.snapshots); // redo a create = restore them (same ids)
    } else if (entry.kind === "request-delete") {
      await deleteRequestsForUndo(entry.snapshots); // redo a delete = delete again
    } else if (entry.kind === "request-status") {
      setLocalRequests((prev) => prev.map((r) => (r.id === entry.item.id ? { ...r, status: entry.item.to } : r)));
      const { ok } = await patchRequestStatus(entry.item.id, entry.item.to);
      if (!ok) setRequestError("The request approval could not be re-applied during redo.");
    } else if (entry.kind === "request-status-multi") {
      const toMap = new Map(entry.items.map((it) => [it.id, it.to]));
      setLocalRequests((prev) => prev.map((r) => (toMap.has(r.id) ? { ...r, status: toMap.get(r.id)! } : r)));
      let failed = 0;
      for (const it of entry.items) { const { ok } = await patchRequestStatus(it.id, it.to); if (!ok) failed++; }
      if (failed > 0) setRequestError(`${failed} request(s) couldn't be re-applied during redo.`);
    }
  }

  const undoRef = useRef(handleUndo);
  const redoRef = useRef(handleRedo);
  const clearRef = useRef<(target?: { staffId: string; date: string } | { staffId: string; date: string }[]) => Promise<void>>(async () => {});
  useEffect(() => { undoRef.current = handleUndo; }, [handleUndo]);
  useEffect(() => { redoRef.current = handleRedo; }, [handleRedo]);

  useEffect(() => {
    function onKeyDown(e: KeyboardEvent) {
      // Keyboard editing IS the primary single-cell path (type a shift code on the
      // active cell, Tab→picker, Delete→clear), so it must work in Live. The edit
      // actions route through the Live-aware funnels (hotkeyAssign/handleClear/the
      // picker); request-mutating keys are blocked separately below.
      // Ignore grid shortcuts while typing in a field (e.g. the dedicated-column
      // initials input, version comment) — otherwise letters/Delete/arrows would
      // hit the active cell instead of the input the user is focused on.
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) {
        return;
      }
      if (keysStayOut(t)) return; // the FM List panel / More menu own their keys (review #7179)
      if (showMonthPicker) {
        if (e.key === "Escape") setShowMonthPicker(false);
        return;
      }
      // While a modal is open, grid hotkeys (letters, "/", "?", arrows, etc.)
      // are suppressed; each modal closes itself on Escape via useEscape.
      if (modalOpen) return;
      if (canEdit && (e.metaKey || e.ctrlKey) && e.key === "z" && !e.shiftKey) {
        e.preventDefault();
        if (liveModeRef.current) liveUndoFnRef.current(); else undoRef.current();
      }
      if (canEdit && (e.metaKey || e.ctrlKey) && (e.key === "y" || (e.key === "z" && e.shiftKey))) {
        e.preventDefault();
        if (liveModeRef.current) liveRedoFnRef.current(); else redoRef.current();
      }
      // "/" toggles request mode. Works whether or not the picker is open
      // (when open, it flips the picker's Assign/Request tab via the shared
      // requestMode state). Input/SELECT/month-picker targets already returned
      // above, so this never fires while typing or in the month menu.
      if (e.key === "/" && canEdit && !liveModeRef.current) {
        e.preventDefault();
        // Entering request mode forces the request overlay on; exiting leaves it
        // as-is (it stays visible until the user hides it via RQ / "?").
        if (!requestMode) setShowRequests(true);
        setRequestMode((m) => !m);
        return;
      }
      // "?" (Shift+/) shows/hides the request overlay — mirrors the "RQ"
      // toolbar button. Distinct key from "/" (request mode), so no collision;
      // not gated on canEdit since it only changes what's displayed.
      if (e.key === "?") {
        e.preventDefault();
        toggleShowRequests();
        return;
      }
      // "+" approves / "!" denies every pending request on the active cell /
      // selection; "^" (Shift+6) RESETS approved/denied ones back to pending
      // (un-approve / un-deny without a verdict). Works in both normal and
      // request mode — they only ever touch eligible requests on the target
      // cells, so a stray +/!/^ over a cell with no request is a no-op. Still
      // blocked in Live/auto-gen mode, where requests sit outside the sandbox.
      if (!liveModeRef.current && !picker && canEdit && !activeDedCol && (activeRow || selection.size > 0) && !e.metaKey && !e.ctrlKey && (e.key === "+" || e.key === "!" || e.key === "^")) {
        e.preventDefault();
        // Card #648 slice 3: with file changes shown and one in a target cell, "+" / "!" decide the
        // file changes INSTEAD of requests, never both (review #3841); "^" only resets requests.
        // Card #841: with FM on, + and ! always decide file changes (FM wins over requests).
        if (plusBangTarget(e.key, barModeRef.current) === "file") {
          void fileDecideRef.current(e.key === "+" ? "approve" : "reject");
          return;
        }
        requestApproveRef.current(e.key === "+" ? "approved" : e.key === "!" ? "declined" : "pending");
        return;
      }
      if (e.key === "Escape" && !picker) {
        setSelection(new Set());
        setSelectionAnchor(null);
        setActiveRow(null);
        setActiveCol(null);
        setActiveDedCol(null);
        setDedSelection(null);
        dedAnchorRef.current = null;
      }
      if (e.key === "Tab" && !picker && canEdit && activeRow && activeCol) {
        e.preventDefault();
        const existing = assignmentMap.get(`${activeCol}:${activeRow}`);
        // Locked cells still open the picker in request mode (requests are
        // independent of the assignment lock); blocked only in assign mode.
        if (!existing?.isLocked || requestMode) {
          if (selection.size === 0) {
            setSelectionAnchor({ staffId: activeCol, date: activeRow });
          }
          const pos = pickerPositionForCell(activeCol, activeRow);
          setPicker({ staffId: activeCol, date: activeRow, ...pos });
        }
      }
      if ((e.key === "Delete" || e.key === "Backspace") && !picker && canEdit && activeRow && activeCol) {
        e.preventDefault();
        if (requestMode && !liveModeRef.current) {
          // Request mode: delete requests on the active cell / selection
          // (assignments are left untouched).
          requestDeleteRef.current();
        } else if (selection.size > 0) {
          clearRef.current();
        } else {
          clearRef.current({ staffId: activeCol, date: activeRow });
        }
      }
      // Dedicated cell (ICU/CARD) active: Delete clears its roster; Enter/F2 opens the
      // inline editor (keyboard parity — dedicated columns have no picker). Both are
      // request-mode gated inside the helpers (never mutate assignments in request mode).
      if (!picker && canEdit && !liveModeRef.current && activeDedCol && activeRow) {
        // Dedicated-column (ICU/CARD) what-if is out of scope for Live; its writes
        // go through the gated handleDedicatedEntry anyway, but skip the keyboard
        // affordances so Live doesn't open a no-op editor.
        if (e.key === "Delete" || e.key === "Backspace") {
          e.preventDefault();
          clearDedRoster(activeDedCol, activeRow);
        } else if (e.key === "Enter" || e.key === "F2") {
          e.preventDefault();
          openDedEditor(activeDedCol, activeRow);
        }
      }
      // Arrow navigation spans staff AND dedicated columns as one ordered list
      // (staff first, then dedicated). Crossing the boundary swaps the active column
      // kind and clears the other kind's selection (no stale range left behind).
      if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(e.key) && !picker && activeRow && (activeCol || activeDedCol)) {
        e.preventDefault();
        const dateIdx = dates.indexOf(activeRow);
        if (dateIdx === -1) return;
        const nStaff = gridStaff.length;
        const totalCols = nStaff + dedicatedColumns.length;
        const colIdx = activeCol
          ? gridStaff.findIndex((p) => p.id === activeCol)
          : nStaff + dedicatedColumns.findIndex((st) => st.id === activeDedCol);
        if (colIdx < 0) return;
        let newDateIdx = dateIdx;
        let newColIdx = colIdx;
        if (e.key === "ArrowUp") newDateIdx = Math.max(0, dateIdx - 1);
        if (e.key === "ArrowDown") newDateIdx = Math.min(dates.length - 1, dateIdx + 1);
        if (e.key === "ArrowLeft") newColIdx = Math.max(0, colIdx - 1);
        if (e.key === "ArrowRight") newColIdx = Math.min(totalCols - 1, colIdx + 1);
        const newDate = dates[newDateIdx];
        setActiveRow(newDate);
        if (newColIdx < nStaff) {
          // Landing on a staff column: clear any dedicated selection/anchor.
          const newProv = gridStaff[newColIdx];
          setActiveCol(newProv.id);
          setActiveDedCol(null);
          setDedSelection(null);
          dedAnchorRef.current = null;
          scrollCellIntoView(scrollRef.current, `${newProv.id}:${newDate}`);
        } else {
          // Landing on a dedicated column: clear staff selection/anchor.
          const st = dedicatedColumns[newColIdx - nStaff];
          setActiveDedCol(st.id);
          setActiveCol(null);
          setSelection(new Set());
          setSelectionAnchor(null);
          setDedSelection(null);
          dedAnchorRef.current = null;
          scrollCellIntoView(scrollRef.current, `ded-${st.id}:${newDate}`);
        }
      }
      // Hotkey letter entry. Bare letter -> assign (unchanged). In request mode
      // letter -> request, with Shift=avoid and Alt=soft. Resolve the letter
      // from KeyboardEvent.code when a modifier is held, since macOS Option
      // mangles e.key into a non-letter / dead key.
      if (!picker && canEdit && !activeDedCol && !e.metaKey && !e.ctrlKey && (activeRow || selection.size > 0)) {
        const usingMods = e.shiftKey || e.altKey;
        let letter: string | null = null;
        if (usingMods && /^Key[A-Z]$/.test(e.code)) letter = e.code.slice(3);
        else if (e.key.length === 1 && /^[a-zA-Z]$/.test(e.key)) letter = e.key.toUpperCase();
        const st = letter ? hotkeyMap.get(letter) : undefined;
        if (st) {
          if (requestMode && !liveModeRef.current) {
            e.preventDefault();
            requestKeyRef.current(st, { avoid: e.shiftKey, soft: e.altKey });
          } else if (!e.altKey) {
            // Assign mode: Alt is reserved for request soft-strength, so it
            // never assigns; bare (or Shift) letter assigns as before.
            e.preventDefault();
            hotkeyAssignRef.current(st);
          }
        }
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [picker, canEdit, activeRow, activeCol, activeDedCol, assignmentMap, dates, gridStaff, dedicatedColumns, dedicatedColumnInitialsData, staff, shiftTypeMap, hotkeyMap, selection, showMonthPicker, requestMode, toggleShowRequests, modalOpen]);

  // Copy the selected cells (or the active cell) to the clipboard as TSV so they paste
  // into Excel/Sheets matching the grid (dates rows, staff cols), values only. Read-only
  // — no canEdit gate. Mirrors the keydown guards (inputs/modals/picker) and yields to
  // the browser when the user has selected real page text and there's no grid selection.
  useEffect(() => {
    function onCopy(e: ClipboardEvent) {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (keysStayOut(t)) return; // the FM List panel / More menu own their keys (review #7179)
      if (showMonthPicker || modalOpen || picker) return;

      // Dedicated-column copy (ICU/CARD): a multi-date dedSelection range, OR the single
      // active dedicated cell (parity with a staff active-cell copy). Initials come from
      // PERSISTED assignments only (never suggestions), matching the editor's roster
      // source — so a copy→paste can't promote a suggestion.
      const dedRange = dedSelection && dedSelection.dates.length > 0;
      const dedCopyId = dedRange ? dedSelection!.shiftTypeId : (activeDedCol && activeRow ? activeDedCol : null);
      const dedCopyDates = dedRange ? dedSelection!.dates : (activeDedCol && activeRow ? [activeRow] : null);
      if (dedCopyId && dedCopyDates) {
        const dedSt = shiftTypeMap.get(dedCopyId);
        if (!dedSt) return;
        // Single active cell (no range): defer to a real page-text selection so we never
        // hijack the user copying text (mirrors the staff active-cell rule).
        if (!dedRange && window.getSelection()?.toString().trim()) return;
        const tsv = dedicatedSelectionTsv(dedCopyDates, (date) => {
          const out: string[] = [];
          for (const p of staff) {
            if (assignmentMap.get(`${p.id}:${date}`)?.code === dedSt.code) out.push(p.initials);
          }
          return out;
        });
        if (tsv == null) return;
        e.clipboardData?.setData("text/plain", tsv);
        e.preventDefault();
        return;
      }

      // An explicit multi-cell grid selection is a strong intent signal and wins over
      // any stray DOM selection. With only an active cell, defer to a real text
      // selection so we never hijack the user copying page text.
      let keys: string[];
      if (selection.size > 0) {
        keys = [...selection];
      } else if (activeRow && activeCol) {
        if (window.getSelection()?.toString().trim()) return; // user is copying text
        keys = [`${activeCol}:${activeRow}`];
      } else {
        return;
      }

      const tsv = selectionToTsv(keys, {
        dateOrder: dates,
        staffOrder: gridStaff.map((p) => p.id),
        // As shown: in Live (autogeneration) the engine's unsaved cells, not the saved grid (#460).
        codeAt: (staffId, date) => effectiveAssignmentMap.get(`${staffId}:${date}`)?.code,
      });
      if (tsv == null) return;
      e.clipboardData?.setData("text/plain", tsv);
      e.preventDefault();
    }
    document.addEventListener("copy", onCopy);
    return () => document.removeEventListener("copy", onCopy);
  }, [selection, activeRow, activeCol, activeDedCol, assignmentMap, effectiveAssignmentMap, dates, gridStaff, showMonthPicker, modalOpen, picker, dedSelection, shiftTypeMap, staff]);

  // Cut (card #460): copy the selected staff cells as shown, then clear them through the same
  // path as Delete (Live: frees the engine re-solves; otherwise a saved delete with Undo).
  // Locked cells are copied but stay. ICU/CARD rosters are not cut (Delete clears those).
  useEffect(() => {
    function onCut(e: ClipboardEvent) {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (keysStayOut(t)) return; // the FM List panel / More menu own their keys (review #7179)
      if (showMonthPicker || modalOpen || picker) return;
      if (activeDedCol || (dedSelection && dedSelection.dates.length > 0)) return;
      let keys: string[];
      if (selection.size > 0) {
        keys = [...selection];
      } else if (activeRow && activeCol) {
        if (window.getSelection()?.toString().trim()) return; // user is cutting page text
        keys = [`${activeCol}:${activeRow}`];
      } else {
        return;
      }
      if (!canEdit) return;
      e.preventDefault();
      if (requestMode && !liveModeRef.current) {
        setPasteToast("Cut clears assignments — exit request mode (press /) first.");
        return;
      }
      // Card #463: in Auto-generate, hand-placed cells can't be cleared: keep them like locked ones.
      const handPlaced = liveModeRef.current && liveBaseInputRef.current ? manualCellKeys(liveBaseInputRef.current.existingAssignments) : new Set<string>();
      const plan = cutPlan(keys, {
        dateOrder: dates,
        staffOrder: gridStaff.map((p) => p.id),
        codeAt: (staffId, date) => effectiveAssignmentMap.get(`${staffId}:${date}`)?.code,
        isLocked: (staffId, date) => !!assignmentMap.get(`${staffId}:${date}`)?.isLocked || handPlaced.has(`${staffId}:${date}`),
      });
      if (plan.tsv == null) return;
      e.clipboardData?.setData("text/plain", plan.tsv);
      if (plan.skippedLocked > 0) setPasteToast(`Copied; ${plan.skippedLocked} locked or hand-placed cell${plan.skippedLocked !== 1 ? "s" : ""} left in place.`);
      if (plan.clears.length > 0) void clearRef.current(plan.clears);
    }
    document.addEventListener("cut", onCut);
    return () => document.removeEventListener("cut", onCut);
  }, [selection, activeRow, activeCol, activeDedCol, assignmentMap, effectiveAssignmentMap, dates, gridStaff, showMonthPicker, modalOpen, picker, dedSelection, canEdit, requestMode]);

  // Paste a clipboard block (from Excel/Sheets or our own copy) positionally from the
  // active cell, filling down and right. Same guards as keydown/copy. Gated to assignment
  // mode — in request mode it no-ops with a hint (it must never silently create firm
  // assignments). Writes atomically via /api/assignments/paste, pushes ONE undo group for
  // everything that persisted, and reverts cleanly if the (all-or-nothing) write fails.
  useEffect(() => {
    // Dedicated-column (ICU/CARD) paste: set each day's roster from a column of initials.
    // Row-level all-or-nothing client-side; the server re-enforces per-date lock/conflict
    // skips authoritatively. One transaction, one undo group, optimistic + full revert.
    async function runDedicatedPaste(block: string[][], sel: { shiftTypeId: string; dates: string[] }) {
      const dedSt = shiftTypeMap.get(sel.shiftTypeId);
      if (!dedSt) return;
      const anchorIdx = dates.indexOf(sel.dates[0]);
      if (anchorIdx < 0) return;

      const resolution = resolveDedicatedPaste(block, anchorIdx, {
        dateOrder: dates,
        shiftCode: dedSt.code,
        resolveInitials: (raw) => {
          const { resolved, unknown } = resolveInitials(raw, staff);
          return { resolvedIds: resolved.map((r) => r.id), unknownCount: unknown.length };
        },
        rosterAt: (date) => staff.filter((p) => assignmentMap.get(`${p.id}:${date}`)?.code === dedSt.code).map((p) => p.id),
        shiftCodeOf: (staffId, date) => assignmentMap.get(`${staffId}:${date}`)?.code ?? null,
        isLocked: (staffId, date) => !!assignmentMap.get(`${staffId}:${date}`)?.isLocked,
      });

      const { groups } = resolution;
      if (groups.length === 0) {
        setPasteToast(dedicatedPasteSummary(dedSt.code, 0, 0, resolution));
        return;
      }

      const involvedKeys = new Set<string>();
      for (const g of groups) for (const id of [...g.addStaffIds, ...g.removeStaffIds]) involvedKeys.add(`${id}:${g.date}`);
      const prevByKey = new Map<string, AssignmentData | null>();
      for (const k of involvedKeys) prevByKey.set(k, assignmentMap.get(k) ?? null);

      // Optimistic: drop involved cells, then add the adds (removes stay dropped).
      setLocalAssignments((prev) => {
        const next = prev.filter((a) => !involvedKeys.has(`${a.staffId}:${a.date}`));
        for (const g of groups) {
          for (const id of g.addStaffIds) {
            next.push({ id: `temp-${id}:${g.date}`, staffId: id, date: g.date, shiftTypeId: dedSt.id, isLocked: false, code: dedSt.code, color: dedSt.color });
          }
        }
        return next;
      });
      setSaving("paste");

      try {
        const res = await fetch("/api/assignments/roster-paste", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ shiftTypeId: dedSt.id, groups }),
        });
        if (!res.ok) throw new Error(String(res.status));
        const { applied, cleared, skippedGroups, requestChanges } = (await res.json()) as {
          applied: AssignmentData[]; cleared: { staffId: string; date: string }[]; skippedGroups: { date: string; reason: string }[]; requestChanges?: AffectedDelta["requests"];
        };
        const appliedKeys = new Set(applied.map((a) => `${a.staffId}:${a.date}`));
        const clearedKeys = new Set(cleared.map((c) => `${c.staffId}:${c.date}`));

        // Reconcile to exactly what the server persisted; restore prior for any involved
        // cell in a server-skipped group (neither applied nor cleared).
        setLocalAssignments((prev) => {
          const next = prev.filter((a) => !involvedKeys.has(`${a.staffId}:${a.date}`)).concat(applied);
          for (const k of involvedKeys) {
            if (!appliedKeys.has(k) && !clearedKeys.has(k)) {
              const prior = prevByKey.get(k);
              if (prior) next.push(prior);
            }
          }
          return next;
        });

        // ONE undo group: applied (prev→next) + cleared (prev→null).
        const undoOps: UndoOp[] = [];
        for (const a of applied) undoOps.push({ staffId: a.staffId, date: a.date, prev: prevByKey.get(`${a.staffId}:${a.date}`) ?? null, next: a });
        for (const c of cleared) undoOps.push({ staffId: c.staffId, date: c.date, prev: prevByKey.get(`${c.staffId}:${c.date}`) ?? null, next: null });
        if (undoOps.length) pushUndo(undoOps);
        applyRequestDelta({ requests: requestChanges });

        const serverLocked = skippedGroups.filter((s) => s.reason === "locked").length;
        const serverConflict = skippedGroups.filter((s) => s.reason === "conflict").length;
        const serverDayCap = skippedGroups.filter((s) => s.reason === "day-full").length;
        setPasteToast(dedicatedPasteSummary(dedSt.code, applied.length, cleared.length, {
          unknown: resolution.unknown,
          conflict: resolution.conflict + serverConflict,
          locked: resolution.locked + serverLocked,
          dayCap: serverDayCap,
          clipped: resolution.clipped,
        }));
      } catch {
        setLocalAssignments((prev) => {
          const next = prev.filter((a) => !involvedKeys.has(`${a.staffId}:${a.date}`));
          for (const prior of prevByKey.values()) if (prior) next.push(prior);
          return next;
        });
        setRequestError("Paste failed — no changes were made.");
      } finally {
        setSaving(null);
      }
    }

    async function onPaste(e: ClipboardEvent) {
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
      if (keysStayOut(t)) return; // the FM List panel / More menu own their keys (review #7179)
      if (showMonthPicker || modalOpen || picker) return;
      if (!canEdit) return;

      const block = parseClipboardGrid(e.clipboardData?.getData("text/plain") ?? "");
      if (block.length === 0) return;

      // Dedicated-column (ICU/CARD) paste takes precedence — isolated path + endpoint.
      // Anchor at the dedSelection range OR, with parity to staff paste, the single
      // active dedicated cell (fills DOWN from there). This is what lets the user click
      // one ICU/CARD cell and paste a whole column of initials — previously a click
      // opened the text <input> and the whole block landed in one cell.
      const dedPasteSel = dedSelection && dedSelection.dates.length > 0
        ? dedSelection
        : (activeDedCol && activeRow ? { shiftTypeId: activeDedCol, dates: [activeRow] } : null);
      if (dedPasteSel) {
        e.preventDefault();
        if (liveModeRef.current) {
          // Dedicated-column (ICU/CARD) what-if is out of scope for Live.
          setPasteToast("Dedicated-column paste isn't available in Live.");
          return;
        }
        if (requestMode) {
          setPasteToast("Paste sets assignments — exit request mode (press /) first.");
          return;
        }
        if (pasteBusyRef.current) return; // ignore a paste while one is committing
        pasteBusyRef.current = true;
        try {
          await runDedicatedPaste(block, dedPasteSel);
        } finally {
          pasteBusyRef.current = false;
        }
        return;
      }

      if (!activeRow || !activeCol) return; // staff paste needs an anchor cell
      e.preventDefault(); // we own this paste

      if (requestMode) {
        setPasteToast("Paste sets assignments — exit request mode (press /) first.");
        return;
      }
      if (pasteBusyRef.current) return; // ignore a paste while one is committing

      const dateIndex = dates.indexOf(activeRow);
      const staffIndex = gridStaff.findIndex((p) => p.id === activeCol);
      if (dateIndex < 0 || staffIndex < 0) return;

      const resolution = resolvePaste(block, { dateIndex, staffIndex }, {
        dateOrder: dates,
        staffOrder: gridStaff.map((p) => p.id),
        codeToId,
        isLocked: (staffId, date) => !!assignmentMap.get(`${staffId}:${date}`)?.isLocked,
      });
      const { sets } = resolution;
      if (sets.length === 0) {
        setPasteToast(pasteSummary(0, resolution));
        return;
      }

      // Live mode: route the pasted block through the what-if engine as batch pins
      // (it ripples like any other edit) instead of persisting.
      if (liveModeRef.current) {
        const ok = liveEditRef.current(sets.map((s) => ({ staffId: s.staffId, date: s.date, shiftTypeId: s.shiftTypeId })), []);
        // On failure liveEdit already raised a specific rejection toast (who/shift/day);
        // only announce the success summary here so we don't overwrite it.
        if (ok) setPasteToast(pasteSummary(sets.length, resolution));
        return;
      }

      // Prior state per target cell — drives both the undo group and failure revert.
      const prevByKey = new Map<string, AssignmentData | null>();
      for (const s of sets) prevByKey.set(`${s.staffId}:${s.date}`, assignmentMap.get(`${s.staffId}:${s.date}`) ?? null);
      const sentKeys = new Set(sets.map((s) => `${s.staffId}:${s.date}`));

      // Optimistic temps.
      setLocalAssignments((prev) => {
        const filtered = prev.filter((a) => !sentKeys.has(`${a.staffId}:${a.date}`));
        const temps = sets.map((s) => {
          const st = shiftTypeMap.get(s.shiftTypeId);
          return { id: `temp-${s.staffId}:${s.date}`, staffId: s.staffId, date: s.date, shiftTypeId: s.shiftTypeId, isLocked: false, code: st?.code ?? "?", color: st?.color ?? "#6b7280" };
        });
        return [...filtered, ...temps];
      });
      pasteBusyRef.current = true;
      setSaving("paste");

      try {
        const res = await fetch("/api/assignments/paste", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cells: sets }),
        });
        if (!res.ok) throw new Error(String(res.status));
        const { applied, skippedLocked = 0, skippedDayCap = 0, requestChanges } = (await res.json()) as { applied: AssignmentData[]; skippedLocked?: number; skippedDayCap?: number; requestChanges?: AffectedDelta["requests"] };
        const appliedKeys = new Set(applied.map((a) => `${a.staffId}:${a.date}`));

        // Reconcile to exactly what the server persisted: drop temps, add authoritative
        // rows, and restore the prior value of any cell the server skipped (its lock).
        setLocalAssignments((prev) => {
          const next = prev.filter((a) => !sentKeys.has(`${a.staffId}:${a.date}`)).concat(applied);
          for (const s of sets) {
            const k = `${s.staffId}:${s.date}`;
            if (!appliedKeys.has(k)) {
              const prior = prevByKey.get(k);
              if (prior) next.push(prior);
            }
          }
          return next;
        });

        // One undo group covering everything that actually persisted.
        const undoOps: UndoOp[] = applied.map((a) => ({ staffId: a.staffId, date: a.date, prev: prevByKey.get(`${a.staffId}:${a.date}`) ?? null, next: a }));
        if (undoOps.length) pushUndo(undoOps);
        applyRequestDelta({ requests: requestChanges });

        setPasteToast(pasteSummary(applied.length, resolution, skippedLocked, skippedDayCap));
      } catch {
        // Atomic write → nothing persisted. Revert the optimistic temps to prior state.
        setLocalAssignments((prev) => {
          const next = prev.filter((a) => !sentKeys.has(`${a.staffId}:${a.date}`));
          for (const prior of prevByKey.values()) if (prior) next.push(prior);
          return next;
        });
        setRequestError("Paste failed — no changes were made.");
      } finally {
        setSaving(null);
        pasteBusyRef.current = false;
      }
    }
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [canEdit, requestMode, activeRow, activeCol, activeDedCol, dates, gridStaff, staff, assignmentMap, codeToId, shiftTypeMap, dedSelection, showMonthPicker, modalOpen, picker]);

  // Auto-dismiss the paste summary toast.
  useEffect(() => {
    if (!pasteToast) return;
    const id = setTimeout(() => setPasteToast(null), 6000);
    return () => clearTimeout(id);
  }, [pasteToast]);

  // While the cell-rejection message is showing, Escape or any click anywhere
  // dismisses it and clears the red cell boundary. The rejected keystroke was
  // already snapped back (the edit never applied), so the cell keeps its original
  // contents — dismissing just removes the message + highlight. Listeners attach
  // after this render, so the keystroke/click that raised the message can't
  // immediately dismiss it; capture phase wins over the grid's own handlers.
  useEffect(() => {
    if (!rejectPopover) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") clearReject(); };
    const onDown = () => clearReject();
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("mousedown", onDown, true);
    return () => {
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("mousedown", onDown, true);
    };
  }, [rejectPopover]);

  const hotkeyAssign = useCallback(async (st: ShiftType) => {
    const cells: { staffId: string; date: string }[] = [];
    if (selection.size > 0) {
      for (const key of selection) {
        if (assignmentMap.get(key)?.isLocked) continue;
        const [pid, d] = key.split(":");
        cells.push({ staffId: pid, date: d });
      }
    } else if (activeCol && activeRow) {
      const existing = assignmentMap.get(`${activeCol}:${activeRow}`);
      if (existing?.isLocked) return;
      cells.push({ staffId: activeCol, date: activeRow });
    }
    if (cells.length === 0) return;

    // Live mode: route the keyboard shift-code entry through the what-if engine.
    if (liveMode) {
      setPicker(null);
      setSelection(new Set());
      setSelectionAnchor(null);
      liveEdit(cells.map((c) => ({ staffId: c.staffId, date: c.date, shiftTypeId: st.id })), []);
      return;
    }

    // Refuse if this would exceed the shift's per-day cap (e.g. a second ORC).
    if (blockedByDayCap(cells.map((c) => ({ staffId: c.staffId, date: c.date, shiftTypeId: st.id })))) {
      setPicker(null);
      return;
    }

    const undoOps: UndoOp[] = cells.map(({ staffId, date }) => {
      const prev = assignmentMap.get(`${staffId}:${date}`) ?? null;
      const next: AssignmentData = {
        id: `temp-${staffId}:${date}`,
        staffId,
        date,
        shiftTypeId: st.id,
        isLocked: false,
        code: st.code,
        color: st.color,
      };
      return { staffId, date, prev, next };
    });
    pushUndo(undoOps);

    setPicker(null);
    setSelection(new Set());
    setSelectionAnchor(null);
    setSaving("bulk");

    setLocalAssignments((prev) => {
      const keys = new Set(cells.map((c) => `${c.staffId}:${c.date}`));
      const filtered = prev.filter((a) => !keys.has(`${a.staffId}:${a.date}`));
      const temps = cells.map((c) => ({
        id: `temp-${c.staffId}:${c.date}`,
        staffId: c.staffId,
        date: c.date,
        shiftTypeId: st.id,
        isLocked: false,
        code: st.code,
        color: st.color,
      }));
      return [...filtered, ...temps];
    });

    try {
      const res = await fetch("/api/assignments/bulk", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cells, shiftTypeId: st.id }),
      });
      if (!res.ok) throw await rejectionError(res);
      const { applied, requestChanges } = await res.json() as { applied: AssignmentData[]; requestChanges?: AffectedDelta["requests"] };
      setLocalAssignments((prev) => {
        const savedKeys = new Set(applied.map((s) => `${s.staffId}:${s.date}`));
        return [...prev.filter((a) => !savedKeys.has(`${a.staffId}:${a.date}`)), ...applied];
      });
      applyRequestDelta({ requests: requestChanges });
    } catch (err) {
      // Revert the optimistic temps to their prior values; surface a day-cap race.
      setLocalAssignments((prev) => {
        const keys = new Set(cells.map((c) => `${c.staffId}:${c.date}`));
        const filtered = prev.filter((a) => !keys.has(`${a.staffId}:${a.date}`));
        const priors = undoOps.map((o) => o.prev).filter((p): p is AssignmentData => !!p);
        return [...filtered, ...priors];
      });
      if ((err as RejectionError)?.dayFull) {
        showRejectAt(cells.map((c) => ({ staffId: c.staffId, date: c.date, shiftTypeId: st.id, reason: "day-full" as const })), (err as RejectionError).serverText);
      } else if ((err as RejectionError)?.busy) {
        setPasteToast((err as Error).message);
      }
    }
    setSaving(null);
  }, [selection, activeCol, activeRow, assignmentMap, liveMode, liveEdit, blockedByDayCap]);

  const hotkeyAssignRef = useRef(hotkeyAssign);
  useEffect(() => { hotkeyAssignRef.current = hotkeyAssign; }, [hotkeyAssign]);

  const handleSelect = useCallback(async (shiftTypeId: string) => {
    if (!picker) return;
    const st = shiftTypeMap.get(shiftTypeId);
    if (!st) return;

    // Determine cells to assign: selection or single cell
    const cells: { staffId: string; date: string }[] = [];
    if (selection.size > 0) {
      for (const key of selection) {
        if (assignmentMap.get(key)?.isLocked) continue;
        const [pid, d] = key.split(":");
        cells.push({ staffId: pid, date: d });
      }
    } else {
      cells.push({ staffId: picker.staffId, date: picker.date });
    }
    if (cells.length === 0) { setPicker(null); return; }

    // Live mode: route the pick through the what-if engine instead of persisting.
    if (liveMode) {
      setPicker(null);
      setSelection(new Set());
      setSelectionAnchor(null);
      liveEdit(cells.map((c) => ({ staffId: c.staffId, date: c.date, shiftTypeId })), []);
      return;
    }

    // Refuse if this would exceed the shift's per-day cap (e.g. a second ORC).
    if (blockedByDayCap(cells.map((c) => ({ staffId: c.staffId, date: c.date, shiftTypeId })))) {
      setPicker(null);
      return;
    }

    // Build undo group
    const undoOps: UndoOp[] = cells.map(({ staffId, date }) => {
      const key = `${staffId}:${date}`;
      const prev = assignmentMap.get(key) ?? null;
      const next: AssignmentData = {
        id: `temp-${key}`,
        staffId,
        date,
        shiftTypeId,
        isLocked: false,
        code: st.code,
        color: st.color,
      };
      return { staffId, date, prev, next };
    });
    pushUndo(undoOps);

    setPicker(null);
    setSelection(new Set());
    setSelectionAnchor(null);
    setSaving("bulk");

    // Optimistic update
    setLocalAssignments((prev) => {
      const keys = new Set(cells.map((c) => `${c.staffId}:${c.date}`));
      const filtered = prev.filter((a) => !keys.has(`${a.staffId}:${a.date}`));
      const temps = cells.map((c) => ({
        id: `temp-${c.staffId}:${c.date}`,
        staffId: c.staffId,
        date: c.date,
        shiftTypeId,
        isLocked: false,
        code: st.code,
        color: st.color,
      }));
      return [...filtered, ...temps];
    });

    try {
      if (cells.length === 1) {
        const { staffId, date } = cells[0];
        const res = await fetch("/api/assignments", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ staffId, date, shiftTypeId }),
        });
        if (!res.ok) throw await rejectionError(res);
        const { requestChanges, ...saved } = await res.json();
        setLocalAssignments((prev) =>
          prev.map((a) => (a.staffId === staffId && a.date === date ? saved : a)),
        );
        applyRequestDelta({ requests: requestChanges });
      } else {
        const res = await fetch("/api/assignments/bulk", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cells, shiftTypeId }),
        });
        if (!res.ok) throw await rejectionError(res);
        const { applied: saved, requestChanges }: { applied: AssignmentData[]; requestChanges?: AffectedDelta["requests"] } = await res.json();
        setLocalAssignments((prev) => {
          const keys = new Set(saved.map((s) => `${s.staffId}:${s.date}`));
          const filtered = prev.filter((a) => !keys.has(`${a.staffId}:${a.date}`));
          return [...filtered, ...saved];
        });
        applyRequestDelta({ requests: requestChanges });
      }
    } catch (err) {
      // Revert the optimistic temps to each cell's prior value (a server 409 day-cap
      // or any failure leaves nothing persisted). Surface a day-cap race with the
      // same red-border + popover the client guard uses.
      setLocalAssignments((prev) => {
        const keys = new Set(cells.map((c) => `${c.staffId}:${c.date}`));
        const filtered = prev.filter((a) => !keys.has(`${a.staffId}:${a.date}`));
        const priors = undoOps.map((o) => o.prev).filter((p): p is AssignmentData => !!p);
        return [...filtered, ...priors];
      });
      if ((err as RejectionError)?.dayFull) {
        showRejectAt(cells.map((c) => ({ staffId: c.staffId, date: c.date, shiftTypeId, reason: "day-full" as const })), (err as RejectionError).serverText);
      } else if ((err as RejectionError)?.busy) {
        setPasteToast((err as Error).message);
      }
    } finally {
      setSaving(null);
    }
  }, [picker, shiftTypeMap, assignmentMap, selection, liveMode, liveEdit, blockedByDayCap]);

  // target: one cell (Delete on the active cell), an exact list of cells (cut, card #460),
  // or nothing (the picker's selection).
  const handleClear = useCallback(async (target?: { staffId: string; date: string } | { staffId: string; date: string }[]) => {
    const list = Array.isArray(target) ? target : null;
    const single = Array.isArray(target) ? undefined : target;
    const anchor = list ? null : (single ?? (picker ? { staffId: picker.staffId, date: picker.date } : null));
    if (list ? list.length === 0 : (!anchor && selection.size === 0)) return;

    // Live mode: clearing a cell FREES it (the engine re-solves the hole) — never
    // a DB delete. Frees route through the what-if engine like every other edit.
    if (liveMode) {
      const candidates: ScenarioFree[] = [];
      if (list) {
        candidates.push(...list);
      } else if (!target && selection.size > 0) {
        for (const key of selection) { const [pid, d] = key.split(":"); candidates.push({ staffId: pid, date: d }); }
      } else if (anchor) {
        candidates.push(anchor);
      }
      // Only free cells that actually hold a shift in the live grid. Clearing an
      // already-empty cell removes nothing, yet "touching" its date would still
      // trigger a full pay-period re-solve — a confusing amber ripple over cells the
      // user never edited (e.g. pressing Delete on a day a staffer can't work).
      const frees = candidates.filter((c) => liveDisplayMap.has(`${c.staffId}:${c.date}`));
      setPicker(null);
      setSelection(new Set());
      setSelectionAnchor(null);
      if (frees.length > 0) liveEdit([], frees);
      return;
    }

    // Explicit target (Delete key) always clears just that cell;
    // selection path only used from picker (no target)
    const cells: { staffId: string; date: string }[] = [];
    if (list) {
      for (const c of list) {
        const a = assignmentMap.get(`${c.staffId}:${c.date}`);
        if (a && !a.isLocked) cells.push(c);
      }
    } else if (!target && selection.size > 0) {
      for (const key of selection) {
        const a = assignmentMap.get(key);
        if (a && !a.isLocked) {
          const [pid, d] = key.split(":");
          cells.push({ staffId: pid, date: d });
        }
      }
    } else if (anchor) {
      const key = `${anchor.staffId}:${anchor.date}`;
      const a = assignmentMap.get(key);
      if (a && !a.isLocked) {
        cells.push(anchor);
      }
    }

    if (cells.length === 0) { setPicker(null); return; }

    // Build undo group
    const undoOps: UndoOp[] = cells.map(({ staffId, date }) => ({
      staffId,
      date,
      prev: assignmentMap.get(`${staffId}:${date}`) ?? null,
      next: null,
    }));
    pushUndo(undoOps);

    setPicker(null);
    setSelection(new Set());
    setSelectionAnchor(null);
    setSaving("bulk");

    // Optimistic removal
    const keys = new Set(cells.map((c) => `${c.staffId}:${c.date}`));
    setLocalAssignments((prev) =>
      prev.filter((a) => !keys.has(`${a.staffId}:${a.date}`)),
    );

    try {
      if (cells.length === 1) {
        const res = await fetch("/api/assignments", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(cells[0]),
        });
        const data = await res.json().catch(() => null);
        applyRequestDelta({ requests: data?.requestChanges });
      } else {
        const res = await fetch("/api/assignments/bulk", {
          method: "DELETE",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cells }),
        });
        const data = await res.json().catch(() => null);
        applyRequestDelta({ requests: data?.requestChanges });
      }
    } catch {
      window.location.reload();
    } finally {
      setSaving(null);
    }
  }, [picker, assignmentMap, selection, liveMode, liveEdit, liveDisplayMap]);
  useEffect(() => { clearRef.current = handleClear; }, [handleClear]);

  const closePicker = useCallback(() => {
    setPicker(null);
  }, []);

  // Request mode: turn picker marks into pending requests for the selected cells.
  // Lower-level save: turn marks + an explicit cell list into request rows and
  // POST them, with optimistic insert and a partial-failure message. Shared by
  // the picker (handleSaveRequests) and the keyboard request path
  // (handleRequestKey) so neither has to fake picker state.
  const saveRequestMarksForCells = useCallback(
    async (cells: { staffId: string; date: string }[], marks: PickerMarks) => {
      const payloads = buildRequestPayloads(marks, groupCellsIntoTargets(cells));
      if (payloads.length === 0) return;

      setSaving("requests");
      setRequestError(null);
      const created: RequestSnapshot[] = [];
      let failed = 0;
      try {
        for (const p of payloads) {
          try {
            const res = await fetch("/api/requests", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(p),
            });
            if (res.ok) created.push(await res.json() as RequestSnapshot);
            else failed++;
          } catch {
            failed++;
          }
        }
      } finally {
        // Show whatever did persist, then surface any failures so a partial
        // save is never silent.
        if (created.length > 0) {
          setLocalRequests((prev) => [...created, ...prev]);
          // One undoable entry for the batch: Cmd-Z deletes the created
          // requests; redo restores them under the same ids via /restore.
          pushUndoEntry({ kind: "request-create", snapshots: created });
        }
        if (failed > 0) {
          setRequestError(
            `${failed} of ${payloads.length} request${payloads.length > 1 ? "s" : ""} failed to save${created.length > 0 ? ` (${created.length} saved)` : ""}.`,
          );
        }
        setSaving(null);
      }
    },
    [],
  );

  const handleSaveRequests = useCallback(
    async (marks: PickerMarks) => {
      if (liveMode) return; // requests are not part of the Live what-if sandbox
      if (!picker) return;
      const cells: { staffId: string; date: string }[] = [];
      if (selection.size > 0) {
        for (const key of selection) {
          const [pid, d] = key.split(":");
          cells.push({ staffId: pid, date: d });
        }
      } else {
        cells.push({ staffId: picker.staffId, date: picker.date });
      }
      setPicker(null);
      setSelection(new Set());
      setSelectionAnchor(null);
      await saveRequestMarksForCells(cells, marks);
    },
    [picker, selection, saveRequestMarksForCells, liveMode],
  );

  // Keyboard request entry (request mode): apply one keystroke's intent to the
  // selection or active cell. Requests coexist with assignments, so locked
  // cells are NOT skipped (a lock pins an assignment, not the right to request).
  const handleRequestKey = useCallback(
    (st: ShiftType, mods: { avoid: boolean; soft: boolean }) => {
      const cells: { staffId: string; date: string }[] = [];
      if (selection.size > 0) {
        for (const key of selection) {
          const [pid, d] = key.split(":");
          cells.push({ staffId: pid, date: d });
        }
      } else if (activeCol && activeRow) {
        cells.push({ staffId: activeCol, date: activeRow });
      }
      if (cells.length === 0) return;
      const marks = keysToRequestIntent(
        { id: st.id, category: st.category, isOffShift: st.isOffShift },
        mods,
      );
      if (!marks) return;
      setSelection(new Set());
      setSelectionAnchor(null);
      void saveRequestMarksForCells(cells, marks);
    },
    [selection, activeCol, activeRow, saveRequestMarksForCells],
  );
  const requestKeyRef = useRef(handleRequestKey);
  useEffect(() => { requestKeyRef.current = handleRequestKey; }, [handleRequestKey]);

  // Request-mode Delete: remove every request overlapping the active cell /
  // selection (a request overlaps when its staff matches and its date range
  // covers the cell's date). Whole-request delete (a ranged request is removed
  // entirely), undoable via a request-delete entry that restores verbatim.
  const handleRequestDelete = useCallback(() => {
    const cells: { staffId: string; date: string }[] = [];
    if (selection.size > 0) {
      for (const key of selection) { const [pid, d] = key.split(":"); cells.push({ staffId: pid, date: d }); }
    } else if (activeCol && activeRow) {
      cells.push({ staffId: activeCol, date: activeRow });
    }
    if (cells.length === 0) return;
    const visibleStatuses = REQUEST_FILTER_STATUSES[requestFilter];
    const snapshots: RequestSnapshot[] = localRequests
      // Only the requests the grid actually RENDERS on a cell under the active RQ
      // filter — so a visible denied request is deletable, while records the filter
      // hides (and the always-hidden withdrawn/fulfilled) are never silently removed.
      .filter((r) => visibleStatuses.includes(r.status)
        && cells.some((c) => c.staffId === r.staffId && r.startDate <= c.date && c.date <= r.endDate))
      .map((r) => ({
        id: r.id, staffId: r.staffId, startDate: r.startDate, endDate: r.endDate,
        kind: r.kind, shiftTypeIds: r.shiftTypeIds, leaveShiftTypeId: r.leaveShiftTypeId,
        strength: r.strength, status: r.status, source: r.source, notes: r.notes, receivedAt: r.receivedAt,
        offStrategyOrder: r.offStrategyOrder,
      }));
    if (snapshots.length === 0) return;
    pushUndoEntry({ kind: "request-delete", snapshots });
    void deleteRequestsForUndo(snapshots); // optimistic remove + DELETE
    // Make the request-vs-assignment split explicit: in request mode Delete removes
    // the REQUEST, not the shift on the cell (the assignment is left in place).
    setPasteToast(`Removed ${snapshots.length} request${snapshots.length > 1 ? "s" : ""} — the shift${snapshots.length > 1 ? "s" : ""} on the schedule ${snapshots.length > 1 ? "are" : "is"} untouched (exit request mode to clear cells).`);
  }, [selection, activeCol, activeRow, localRequests, requestFilter, liveMode]);
  const requestDeleteRef = useRef(handleRequestDelete);
  useEffect(() => { requestDeleteRef.current = handleRequestDelete; }, [handleRequestDelete]);

  // + / ! / ^ : approve / deny / reset-to-pending every eligible request
  // overlapping the active cell / selection (works in normal and request mode). + and ! act on requests that
  // are PENDING right now; ^ reverses a decision, acting on requests that are
  // currently approved or declined. The decision is made against a PRE-BATCH
  // snapshot so co-approval/reversion triggered by an earlier PATCH can't make it
  // order-dependent. Approving a single-shift request also places that shift
  // (server-side; mirrored locally), skipping requests whose covered days are
  // locked-and-unsatisfied (which the server would 409).
  // Card #993 P6: one batch at a time, from the keys and the violet bar alike (two quick presses
  // ran two overlapping batches before). requestBusy is the same, for rendering: the bar stays up
  // with its buttons off, and says how far the batch has got.
  const requestDeciding = useRef(false);
  const [requestBusy, setRequestBusy] = useState<{ verb: string; done: number; total: number; month: string } | null>(null);
  // Card #993 P6: the bar passes its own cells (the month's pending requests in shown columns, or
  // the selection's), frozen at the click; eligibility is still decided here from the PRE-BATCH
  // snapshot, so a request decided meanwhile in this browser is skipped.
  const handleRequestSetStatus = useCallback(async (target: "approved" | "declined" | "pending", only?: { cells: readonly { staffId: string; date: string }[]; scope: "all" | "selected" }) => {
    if (requestDeciding.current) return;
    const cells: { staffId: string; date: string }[] = [];
    if (only) {
      cells.push(...only.cells);
    } else if (selection.size > 0) {
      for (const key of selection) { const [pid, d] = key.split(":"); cells.push({ staffId: pid, date: d }); }
    } else if (activeCol && activeRow) {
      cells.push({ staffId: activeCol, date: activeRow });
    }
    if (cells.length === 0) return;

    // PRE-BATCH snapshot of the eligible requests (so a cascade from an earlier
    // PATCH in this batch can't make the decision order-dependent). + / ! target
    // pending requests; ^ (reset-to-pending) targets ones that already have a
    // decision (approved/declined) — a no-op on already-pending requests.
    const isEligible = target === "pending"
      ? (s: RequestStatus) => s === "approved" || s === "declined"
      : (s: RequestStatus) => s === "pending";
    const explicit = localRequests
      .filter((r) => isEligible(r.status) && cells.some((c) => c.staffId === r.staffId && r.startDate <= c.date && c.date <= r.endDate))
      .map((r) => r.id);
    if (explicit.length === 0) return;

    // Capture every request's status BEFORE the batch so we can record the FULL
    // set that changes — explicit approvals/denials AND any co-approved/reverted
    // neighbors — so undo reverts the whole cascade, not just the keys pressed.
    const preStatus = new Map(localRequests.map((r) => [r.id, r.status]));
    const staffOfId = new Map(localRequests.map((r) => [r.id, r.staffId]));
    const verb = target === "approved" ? "Approving" : target === "declined" ? "Denying" : "Resetting";
    const month = monthLabel(viewYear, viewMonth);

    requestDeciding.current = true;
    setRequestBusy({ verb, done: 0, total: explicit.length, month });
    setLocalRequests((prev) => prev.map((r) => (explicit.includes(r.id) ? { ...r, status: target } : r)));
    let result: BatchResult<RequestStatus>;
    try {
      // Card #70: every status change IN THE ORDER IT HAPPENED — each explicit change, then the
      // neighbors its cascade moved — so Undo can replay them newest-first.
      result = await runRequestStatusBatch<RequestStatus>({
        ids: explicit, target, preStatus, fallback: "pending",
        patch: (id, t) => patchRequestStatus(id, t),
        staffOf: (id) => staffOfId.get(id) ?? "",
        onResult: (id, outcome, r, restoreTo) => {
          // Card #67: a flagged approval kept its status on the server and is marked "needs
          // resolving" with the reason; a failed one goes back. Card #998: back to its latest
          // confirmed status (an earlier PATCH of this batch may have co-approved it).
          if (outcome === "flagged") setLocalRequests((prev) => prev.map((x) => (x.id === id ? { ...x, status: restoreTo, flaggedReason: r.flaggedReason ?? null } : x)));
          else if (outcome === "failed") setLocalRequests((prev) => prev.map((x) => (x.id === id ? { ...x, status: restoreTo } : x)));
        },
        onProgress: (done, total) => { if (printMountedRef.current) setRequestBusy({ verb, done, total, month }); },
      });
    } finally {
      requestDeciding.current = false;
      if (printMountedRef.current) setRequestBusy(null);
    }
    // The page was left while the batch ran: nothing to show.
    if (!printMountedRef.current) return;
    const { ops, failed, busy, busyText, flagged, flaggedReason, stillScheduled } = result;

    // Record undo by blast radius: a change confined to ONE request is a single
    // PATCH to reverse; a multi-cell batch or a co-approval cascade that moved
    // neighbors records the FULL change set (request-status-multi) so undo/redo
    // replays every request — sequentially, letting reconcile converge. Only what
    // the server applied is recorded (a failed or flagged request records nothing).
    if (ops.length === 1) pushUndoEntry({ kind: "request-status", item: ops[0] });
    else if (ops.length > 1) pushUndoEntry({ kind: "request-status-multi", items: ops });
    if (stillScheduled.length > 0) {
      // Anchor the heads-up beside the offending cell (amber, non-blocking) — a top
      // toast was easy to miss. The shift stayed, so the request re-approves unless
      // it's cleared. Pick the first still-scheduled cell that's actually on screen.
      const first = stillScheduled[0];
      const more = stillScheduled.length > 1 ? ` (+${stillScheduled.length - 1} more)` : "";
      anchorPopover(`${first.staffId}:${first.date}`, `${first.code} still here — re-approves unless you delete this shift.${more}`, "advisory");
    }
    if (failed > 0) {
      const done = target === "approved" ? "approved" : target === "declined" ? "denied" : "reset to pending";
      setRequestError(requestFailureText({ failed, busy, busyText, verb: done }));
    } else if (flagged > 0) {
      setRequestError(requestFlaggedText(flagged, flaggedReason));
    } else if (target !== "pending") {
      // Card #841: a request is decided as a whole; say so when it reaches past the cells acted on
      // (another month included). Card #998: named by the month the batch started in.
      const decided = ops.filter((o) => explicit.includes(o.id)).map((o) => o.id);
      const beyond = requestsBeyondCells(localRequests, decided, cells);
      const note = wholeDecisionText(target, beyond, only?.scope, month);
      if (note) setPasteToast(note);
    }
  }, [selection, activeCol, activeRow, localRequests, viewYear, viewMonth]);
  const requestApproveRef = useRef(handleRequestSetStatus);
  useEffect(() => { requestApproveRef.current = handleRequestSetStatus; }, [handleRequestSetStatus]);

  // Card #648 slice 3: Approve / Reject the file changes (FM marks) in the selected cells, like
  // requests ("+" / "!" while FM is on). One request per upload, each with its own key; the server
  // checks everything again. Unseen rule warnings are confirmed once and sent back as seen. Written
  // cells reload the page (as a merge does); otherwise the marks are read again.
  const fileDeciding = useRef(false);
  // Card #993: the same, for rendering (the bar's buttons are off while a decision is on its way).
  const [fileBusy, setFileBusy] = useState(false);
  const FILE_WROTE_IN_LIVE = "The file changes were written to the schedule. Leave Live mode and reload the page to see them.";
  // Card #841: the rule warning is YoSched's own dialog, bound to the operation's own check (alive).
  const fileSendDeps = useCallback((alive: () => boolean): SendDeps => ({
    post: async (body) => {
      const r = await fetch("/api/schedule/merge/pending/decide", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      return { ok: r.ok, status: r.status, json: await r.json().catch(() => null) };
    },
    confirm: (text) => confirmGate.ask(text, alive),
    key: () => crypto.randomUUID(),
  }), [confirmGate]);
  // Card #993: the bar passes its own cells (the month's changes in shown columns, or the selection's).
  const handleFileDecide = useCallback(async (action: "approve" | "reject", only?: readonly { staffId: string; date: string }[]) => {
    if (fileDeciding.current || liveModeRef.current || !canEdit) return;
    const cells = only ?? targetCells(selection, activeCol, activeRow);
    // Classed against what the page shows now: a change that became a conflict needs a choice.
    const plan = planFileDecisions(fileMarks, cells, action, (sid, d) => assignmentMap.get(`${sid}:${d}`)?.shiftTypeId ?? null);
    if (plan.batches.length === 0) { setPasteToast(plan.needChoice ? decidedText({}, plan.needChoice) : "No file change to decide in the selected cells."); return; }
    fileDeciding.current = true;
    setFileBusy(true);
    // Checked before every prompt and send, and while the dialog is open: FM off, Live, another month.
    const alive = () => printMountedRef.current && !liveModeRef.current && showFileChangesRef.current && viewKeyRef.current === viewKey;
    let r: Awaited<ReturnType<typeof sendFileBatches>>;
    try {
      r = await sendFileBatches(plan.batches, fileSendDeps(alive), alive);
    } finally {
      fileDeciding.current = false;
      setFileBusy(false);
    }
    // The page was left while the reply was on its way: nothing to show, and no reload of the next page (review #3853).
    if (!printMountedRef.current) return;
    const { total, wrote, problem } = r;
    if (wrote) {
      if (problem) window.alert(problem);
      // A reload would drop a Live sandbox opened meanwhile (async-guard-covers-mode-and-unmount).
      if (liveModeRef.current) { window.alert(FILE_WROTE_IN_LIVE); return; }
      window.location.reload();
      return;
    }
    setFileRefresh((n) => n + 1);
    setPasteToast(problem ?? decidedText(total, plan.needChoice));
  }, [canEdit, selection, activeCol, activeRow, fileMarks, assignmentMap, fileSendDeps, viewKey]);
  const fileDecideRef = useRef(handleFileDecide);
  useEffect(() => { fileDecideRef.current = handleFileDecide; }, [handleFileDecide]);
  // Card #841: an open confirmation answers "no" once its operation is no longer valid. After the
  // effects that update the refs its check reads (liveModeRef, showFileChangesRef, viewKeyRef).
  useEffect(() => { confirmGate.recheck(); }, [confirmGate, showFileChanges, liveMode, viewKey, filePanel]);

  // Card #841: one approval bar for requests and file merge. FM wins when both are on; named apart
  // from requestMode (request entry with "/"). Approve / Reject act on the selection only.
  const barMode = barModeOf({ canEdit, liveMode, showFileChanges, showRequests });
  const barModeRef = useRef<BarMode>(barMode);
  useEffect(() => { barModeRef.current = barMode; }, [barMode]);
  // Card #993: the orange FM bar. Its buttons act on the selection's file changes, else on the
  // month's in the shown columns; the counts follow the decision's own rule.
  const fileBar = useMemo(() => (barMode === "file" ? fileBarModel({
    marks: fileMarks, year: viewYear, month: viewMonth,
    shownStaffIds: gridStaff.map((p) => p.id),
    selection,
    nowOf: (sid, d) => assignmentMap.get(`${sid}:${d}`)?.shiftTypeId ?? null,
    imports: pendingView?.imports ?? [],
  }) : null), [barMode, fileMarks, viewYear, viewMonth, gridStaff, selection, assignmentMap, pendingView]);
  const fileBarActs = fileBar ? barActions(fileBar, pendingReadState, !!pendingView?.truncated, fileBusy) : { approve: false, reject: false };
  // An empty month offers only Done, unless a selected shown day outside the month holds a change.
  const fileBarEmpty = !!fileBar && barOnlyDone(fileBar, pendingReadState, !!pendingView?.truncated);
  // Card #993 P3c: the cells Don't import left unread, over the files shown (an older server: none).
  const fileNotImported = pendingNotImported(pendingView?.imports ?? []);
  // Card #993 P5-2: the List of the bar (card #1018 L5: a floating box over the grid). Its rows are the bar's own (listRows), so the
  // counts can't disagree. It closes with the bar (Done, FM off, Live), on another month, and on Esc.
  const [fileListOpen, setFileListOpen] = useState(false);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { setFileListOpen(false); }, [barMode, viewKey]);
  const fileListRows = useMemo(() => (barMode === "file" && fileListOpen ? listRows({
    marks: fileMarks, year: viewYear, month: viewMonth,
    shownStaffIds: gridStaff.map((p) => p.id),
    nowOf: (sid, d) => assignmentMap.get(`${sid}:${d}`)?.shiftTypeId ?? null,
  }) : []), [barMode, fileListOpen, fileMarks, viewYear, viewMonth, gridStaff, assignmentMap]);
  // Card #993 P6: the violet RQ bar. Its buttons act on the selection's pending requests, else on
  // the month's in the shown columns; counts are requests (a request is decided as a whole). It
  // shows while something is pending (or the selection holds a pending request) and stays up while
  // a batch runs, since the batch marks its requests decided before the server answers.
  const requestBar = useMemo(() => (barMode === "requests" ? requestBarModel({
    requests: localRequests, year: viewYear, month: viewMonth,
    shownStaffIds: gridStaff.map((p) => p.id),
    selection, requestFilter,
  }) : null), [barMode, localRequests, viewYear, viewMonth, gridStaff, selection, requestFilter]);
  const requestBarUp = !!requestBar && (requestBarShown(requestBar) || !!requestBusy);
  const requestBarActs = !!requestBar && !requestBusy && requestBar.approve.count > 0;

  // Card #648 slice 4: the panel's choice, sent like the buttons' decisions. Busy while it is on
  // its way (one decision at a time, with the keys and buttons too). The reply is dropped if the
  // grid is gone; written cells reload the page (as a merge does); otherwise the marks are read
  // again, and the reply is shown only in the panel that asked (closed on success).
  const fileCodeOf = useCallback((id: string | null) => (id === null ? "blank" : shiftTypeMap.get(id)?.code ?? "?"), [shiftTypeMap]);
  const fileNameOf = useCallback((importId: string) => {
    const imp = pendingView?.imports.find((i) => i.id === importId);
    return imp ? imp.fileLabel || imp.fileName : "The file";
  }, [pendingView]);
  const filePanelMark = filePanelOpen && filePanel ? fileMarks.get(filePanel.key) ?? null : null;
  const filePanelModel = useMemo(() => {
    if (!filePanel || !filePanelMark) return null;
    return panelModel(filePanelMark, assignmentMap.get(filePanel.key)?.shiftTypeId ?? null, fileCodeOf, fileNameOf);
  }, [filePanel, filePanelMark, assignmentMap, fileCodeOf, fileNameOf]);
  // Card #648 slice 5: the mark of a place (a dedicated or Other column cell, or the date row,
  // `compact`) carrying hidden people's file changes or notes. A click lists the changes; notes
  // are display-only. Never printed.
  const fileSpot = (place: string, compact = false) => {
    const p = filePlaces.places.get(place);
    if (!p) return null;
    const opens = p.keys.some((k) => panelOpens({ canEdit, liveMode, showFileChanges }, fileMarks, k));
    return (
      <span
        data-file-place={place.slice(0, place.indexOf(":"))}
        data-print-hide
        className={`absolute bottom-0 right-0 px-0.5 text-[8px] font-bold leading-none whitespace-nowrap ${p.keys.length ? "text-orange-400" : "text-orange-300/80 italic"} ${opens ? "cursor-pointer hover:text-orange-200" : ""}`}
        onMouseDown={(e) => { if (opens) e.stopPropagation(); }}
        onClick={(e) => { if (!opens) return; e.stopPropagation(); openFileGroup(place); }}
        onMouseEnter={(e) => showTip(setTooltip, p.tip, e)}
        onMouseLeave={() => setTooltip(null)}
      >
        {compact && p.keys.length ? `FM ${p.keys.length}` : p.label}
      </span>
    );
  };
  const handleFilePanelAction = useCallback(async (action: PanelAction) => {
    const p = filePanelRef.current;
    if (!p || fileDeciding.current || liveModeRef.current) return;
    fileDeciding.current = true;
    setFileBusy(true);
    setFilePanelState({ ...p, busy: true, message: null });
    let r: Awaited<ReturnType<typeof sendFileBatches>>;
    try {
      // Checked before every prompt and send: a closed panel neither asks nor sends more (review #3850).
      const alive = () => printMountedRef.current && !liveModeRef.current && filePanelRef.current?.id === p.id;
      r = await sendFileBatches(action.batches, fileSendDeps(alive), alive);
    } finally {
      fileDeciding.current = false;
      setFileBusy(false);
    }
    if (!printMountedRef.current) return;
    if (r.wrote) {
      if (r.problem) window.alert(r.problem);
      if (liveModeRef.current) { window.alert(FILE_WROTE_IN_LIVE); return; }
      window.location.reload();
      return;
    }
    if (r.stale || !r.problem) setFileRefresh((n) => n + 1);
    if (filePanelRef.current?.id !== p.id) return;
    if (r.problem) setFilePanelState({ ...filePanelRef.current, busy: false, message: r.problem });
    else { setFilePanelState(null); setPasteToast(decidedText(r.total, 0)); }
  }, [fileSendDeps, setFilePanelState]);

  // Delete an existing request (the × in the picker's request list).
  const handleDeleteRequest = useCallback(async (id: string) => {
    if (liveMode) return; // requests are not part of the Live what-if sandbox
    setLocalRequests((prev) => prev.filter((r) => r.id !== id)); // optimistic
    try {
      const res = await fetch(`/api/requests/${id}`, { method: "DELETE" });
      if (!res.ok) setRequestError("Failed to delete request.");
    } catch {
      setRequestError("Failed to delete request.");
    }
  }, [liveMode]);

  function handleDragStart(staffId: string, date: string, e: React.DragEvent) {
    if (!canEdit) { e.preventDefault(); return; }
    // In Live the draggable content is the live-grid cell, not the saved one.
    const a = liveMode ? liveDisplayMap.get(`${staffId}:${date}`) : assignmentMap.get(`${staffId}:${date}`);
    if (!a || a.isLocked) { e.preventDefault(); return; }
    setDragSource({ staffId, date });
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", `${staffId}:${date}`);
  }

  function handleDragOver(staffId: string, date: string, e: React.DragEvent) {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const key = `${staffId}:${date}`;
    if (dragOver !== key) setDragOver(key);
  }

  function handleDragLeave() {
    setDragOver(null);
  }

  function handleDragEnd() {
    setDragSource(null);
    setDragOver(null);
  }

  const handleDrop = useCallback(async (toStaffId: string, toDate: string, e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(null);

    // Live mode: drag DISPLACES (it doesn't swap). Pin the dragged cell's shift at
    // the target and FREE the source; the engine re-solves — bumping any occupant
    // of the target and backfilling the freed source as coverage requires (#231).
    if (liveMode) {
      const from = dragSource;
      setDragSource(null);
      if (!from) return;
      if (from.staffId === toStaffId && from.date === toDate) return;
      const fromCell = liveDisplayMap.get(`${from.staffId}:${from.date}`);
      if (!fromCell) return;
      liveEdit(
        [{ staffId: toStaffId, date: toDate, shiftTypeId: fromCell.shiftTypeId }],
        [{ staffId: from.staffId, date: from.date }],
      );
      return;
    }

    if (!dragSource) return;
    const { staffId: fromStaffId, date: fromDate } = dragSource;
    setDragSource(null);

    if (fromStaffId === toStaffId && fromDate === toDate) return;

    const fromA = assignmentMap.get(`${fromStaffId}:${fromDate}`);
    const toA = assignmentMap.get(`${toStaffId}:${toDate}`);
    if (!fromA || fromA.isLocked || toA?.isLocked) return;

    // Refuse a move/swap that would exceed a shift's per-day cap on a landing date
    // (the dragged shift lands on toDate; a swapped-back shift lands on fromDate).
    // The drag SOURCE cell is vacated, so free it from the count — otherwise moving
    // the day's only capped shift to an empty cell would falsely self-reject.
    const dropProposed: DayCapCell[] = [{ staffId: toStaffId, date: toDate, shiftTypeId: fromA.shiftTypeId }];
    if (toA) dropProposed.push({ staffId: fromStaffId, date: fromDate, shiftTypeId: toA.shiftTypeId });
    if (blockedByDayCap(dropProposed, [{ staffId: fromStaffId, date: fromDate }])) return;

    const fromKey = `${fromStaffId}:${fromDate}`;
    const toKey = `${toStaffId}:${toDate}`;

    pushUndo([
      { staffId: fromStaffId, date: fromDate, prev: fromA, next: toA ?? null },
      { staffId: toStaffId, date: toDate, prev: toA ?? null, next: { ...fromA, staffId: toStaffId, date: toDate, id: `temp-${toKey}` } },
    ]);

    setSaving(fromKey);

    // Optimistic update
    setLocalAssignments((prev) => {
      const next = prev.filter(
        (a) => !(a.staffId === fromStaffId && a.date === fromDate) &&
               !(a.staffId === toStaffId && a.date === toDate)
      );
      // Move source to target
      next.push({ ...fromA, staffId: toStaffId, date: toDate, id: `temp-${toKey}` });
      // If target had assignment, move it to source (swap)
      if (toA) {
        next.push({ ...toA, staffId: fromStaffId, date: fromDate, id: `temp-${fromKey}` });
      }
      return next;
    });

    try {
      const res = await fetch("/api/assignments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "swap",
          from: { staffId: fromStaffId, date: fromDate },
          to: { staffId: toStaffId, date: toDate },
        }),
      });
      if (!res.ok) throw await rejectionError(res);
      const result = await res.json();

      setLocalAssignments((prev) => {
        const next = prev.filter(
          (a) => (!a.id.startsWith("temp-")
            || (a.staffId !== fromStaffId && a.staffId !== toStaffId))
            && !(a.staffId === toStaffId && a.date === toDate)
            && !(a.staffId === fromStaffId && a.date === fromDate)
        );
        if (result.moved) next.push(result.moved);
        if (result.swapped) next.push(result.swapped);
        return next;
      });
      applyRequestDelta({ requests: result.requestChanges });
    } catch (err) {
      if ((err as RejectionError)?.dayFull) {
        // Day-cap race: restore both cells to their prior occupants and warn,
        // rather than forcing a full reload.
        setLocalAssignments((prev) => {
          const next = prev.filter((a) => !(a.staffId === fromStaffId && a.date === fromDate) && !(a.staffId === toStaffId && a.date === toDate));
          next.push(fromA);
          if (toA) next.push(toA);
          return next;
        });
        showRejectAt([{ staffId: toStaffId, date: toDate, shiftTypeId: fromA.shiftTypeId, reason: "day-full" }], (err as RejectionError).serverText);
      } else if ((err as RejectionError)?.busy) {
        // Nothing moved on the server: put both cells back and say so, no reload.
        setLocalAssignments((prev) => {
          const next = prev.filter((a) => !(a.staffId === fromStaffId && a.date === fromDate) && !(a.staffId === toStaffId && a.date === toDate));
          next.push(fromA);
          if (toA) next.push(toA);
          return next;
        });
        setPasteToast((err as Error).message);
      } else {
        window.location.reload();
      }
    } finally {
      setSaving(null);
    }
  }, [dragSource, assignmentMap, liveMode, liveDisplayMap, liveEdit, blockedByDayCap]);

  // Compute warnings for picker preview (uses picker cell for single, first selected cell for bulk)
  const pickerWarnings = useMemo(() => {
    if (!picker) return new Map<string, Warning[]>();
    const { staffId, date } = picker;
    const cellStaff = staffMap.get(staffId);
    if (!cellStaff) return new Map<string, Warning[]>();

    const result = new Map<string, Warning[]>();
    for (const st of shiftTypes) {
      if (st.category === "other") continue;
      const warnings = checkCellWarnings({
        staffId,
        date,
        shiftTypeId: st.id,
        staff: cellStaff,
        shiftTypeMap,
        assignmentMap,
        allStaff: staff,
        holidaySet,
        followRuleMap,
        scheduleRequests: approvedRequests,
      });
      if (warnings.length > 0) {
        result.set(st.id, warnings);
      }
    }
    return result;
  }, [picker, staffMap, shiftTypes, shiftTypeMap, assignmentMap, staff, holidaySet, followRuleMap, approvedRequests]);

  // Selection count for picker header
  const selectionCount = selection.size;

  async function enterLive() {
    if (!dates.length) return;
    setLiveLoading(true);
    try {
      // Card #467: say which priority factors this build's engine knows (the route omits newer rows otherwise).
      const res = await fetch(`/api/auto-schedule/inputs?start=${dates[0]}&end=${dates[dates.length - 1]}`, {
        headers: { [FACTORS_HEADER]: DEFAULT_FACTOR_ORDER.join(",") },
      });
      if (!res.ok) {
        console.error("Live: failed to load engine inputs", res.status);
        return;
      }
      const raw: unknown = await res.json();
      // Version-skew guard: a bundle this build's engine cannot key on (e.g. the
      // pre-id-link server after a rollback) must not be solved — reload instead.
      const problem = liveBundleProblem(raw);
      if (problem) {
        console.error("Live: incompatible engine input bundle");
        window.alert(problem);
        return;
      }
      const bundle = raw as AutoScheduleInput;
      // Snapshot the SAVED DB grid (pre-overlay) — the Accept diff baseline, so the
      // engine's enter-time fills of empty slots are committed on Accept (WYSIWYG).
      const saved = new Map<string, string>();
      for (const a of bundle.existingAssignments) saved.set(`${a.staffId}:${a.date}`, a.shiftTypeId);
      liveSavedGridRef.current = saved;
      // The sandbox operates directly on the saved DB grid (no preview overlay).
      const liveInput = bundle;
      liveInputRef.current = liveInput;
      livePinsRef.current = new Map();
      liveFreesRef.current = new Set();
      liveTouchedRef.current = new Set();
      liveUndoStack.current = [];
      liveRedoStack.current = [];

      // No-op re-solve: with the whole baseline locked and nothing pinned/freed,
      // the engine reproduces the current grid (a complete schedule ⇒ 0 ripple).
      const outcome = applyScenario(liveInput, [], []);
      // Snapshot the enter-time grid (incl. any engine fills of empty cells) as the
      // Accept baseline — only later, user-driven divergence from this gets saved.
      const initial = new Map<string, string>();
      for (const c of outcome.grid) initial.set(`${c.staffId}:${c.date}`, c.shiftTypeId);
      liveInitialGridRef.current = initial;
      // Re-solve base = the complete enter-time grid, with true lock flags carried
      // from the bundle (engine-filled cells are unlocked/discretionary).
      const lockedKeys = new Set<string>();
      // Carry the saved cells' provenance so Live re-solves keep manual cells
      // fixed (freesForScope never frees source "manual"); engine-filled empty
      // cells aren't in the map and stay discretionary (undefined source).
      const sourceByKey = new Map<string, string | undefined>();
      for (const a of liveInput.existingAssignments) {
        if (a.isLocked) lockedKeys.add(`${a.staffId}:${a.date}`);
        sourceByKey.set(`${a.staffId}:${a.date}`, a.source);
      }
      liveBaseInputRef.current = {
        ...liveInput,
        existingAssignments: outcome.grid.map((c) => ({
          staffId: c.staffId,
          date: c.date,
          shiftTypeId: c.shiftTypeId,
          code: c.code,
          isLocked: lockedKeys.has(`${c.staffId}:${c.date}`),
          source: sourceByKey.get(`${c.staffId}:${c.date}`),
        })),
      };
      clearReject();
      setRequestMode(false); // Live is assign-only; requests aren't part of the sandbox
      setLiveOutcome(outcome);
      setLiveMode(true);
    } catch (e) {
      console.error("Live: enter failed", e);
    } finally {
      setLiveLoading(false);
    }
  }

  function cancelLive() {
    setLiveMode(false);
    setLiveOutcome(null);
    clearReject();
    liveInputRef.current = null;
    liveBaseInputRef.current = null;
    liveInitialGridRef.current = new Map();
    liveSavedGridRef.current = new Map();
    livePinsRef.current = new Map();
    liveFreesRef.current = new Set();
    liveTouchedRef.current = new Set();
    liveUndoStack.current = [];
    liveRedoStack.current = [];
  }

  async function acceptLive() {
    const outcome = liveOutcome;
    if (!outcome) { cancelLive(); return; }
    // WYSIWYG persist: commit every cell that differs from the SAVED DB grid — the
    // engine's enter-time fills of empty slots, the user's edits, and the ripple
    // alike (all of it is on screen). Diffing against the saved grid (NOT the
    // enter-time snapshot) is what stops the auto-fills from being silently dropped.
    // Every committed cell is tagged source:"auto" + autoMonth server-side, so Clear
    // Auto wipes the whole generated schedule back to its pre-generate state.
    const toApply = cellsToCommitOnAccept(outcome.grid, liveSavedGridRef.current);
    if (toApply.length === 0) { cancelLive(); return; }
    setLiveLoading(true);
    // Stays true only when the server refused the batch over a per-day cap: the Live
    // sandbox is kept (nothing was saved) and the offending cell is flagged so the
    // user can fix it and accept again, instead of silently losing the whole run.
    let keepLive = false;
    try {
      const res = await fetch("/api/auto-schedule", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        // Send the viewed range so the server stamps each accepted cell's owning
        // month (autoMonth) — so Clear Auto removes the whole generated schedule
        // (including any spill into adjacent months) back to its pre-generate state.
        body: JSON.stringify({
          suggestions: toApply,
          startDate: dates[0],
          endDate: dates[dates.length - 1],
        }),
      });
      if (!res.ok) {
        const body = await res.json().catch(() => null);
        if (body?.reason === "day-full") {
          // The server's view of the caps or of the saved grid differed from ours
          // (a rule or another user's edit landed after Live started): show the
          // same rejection a manual over-cap edit gets, anchored on the cell(s) it named.
          const cells: ScenarioPinRejection[] = (Array.isArray(body.rejected) && body.rejected.length > 0
            ? (body.rejected as { staffId: string; date: string; shiftTypeId: string }[])
            : [{ staffId: String(body.staffId ?? ""), date: String(body.date ?? ""), shiftTypeId: String(body.shiftTypeId ?? "") }]
          ).map((r) => ({ staffId: r.staffId, date: r.date, shiftTypeId: r.shiftTypeId, reason: "day-full" as const }));
          setLiveReject(cells);
          showRejectAt(cells, typeof body.error === "string" && body.error.length > 0 ? body.error : undefined);
          keepLive = true;
          return;
        }
        if (body?.reason === "busy") {
          // The server gave up waiting for another save on one of these days: nothing
          // was written. Keep the sandbox exactly as it is and let the user accept again.
          setPasteToast(typeof body.error === "string" && body.error.length > 0 ? body.error : "Another edit is still saving — try again");
          keepLive = true;
          return;
        }
        throw new Error(body?.error ?? `request failed: ${res.status}`);
      }
      const data = await res.json();
      const applied: AssignmentData[] = data.applied;
      const undoOps: UndoOp[] = applied.map((a) => ({
        staffId: a.staffId,
        date: a.date,
        prev: assignmentMap.get(`${a.staffId}:${a.date}`) ?? null,
        next: a,
      }));
      setLocalAssignments((prev) => {
        const keys = new Set(applied.map((a) => `${a.staffId}:${a.date}`));
        return [...prev.filter((a) => !keys.has(`${a.staffId}:${a.date}`)), ...applied];
      });
      applyRequestDelta({ requests: data.requestChanges });
      pushUndo(undoOps);
    } catch (e) {
      console.error("Live: accept failed", e);
    } finally {
      setLiveLoading(false);
      if (!keepLive) cancelLive();
    }
  }

  // The unified Live edit (#231 core principle): every legal cell change — picker
  // pick, clear, drag, keyboard — funnels here as pins (new content) + frees (cells
  // the edit emptied). The model is a CONSTRAINED RE-OPTIMIZATION: the user's
  // accumulated pins and the originally-locked cells are held fixed, EVERYTHING ELSE
  // is freed, and the engine re-solves the rest to stay feasible — that re-solve IS
  // the ripple/compensation (rebalanced hours, backfilled coverage, etc.). We always
  // re-solve from the enter-time input so the result is deterministic per pin-set.
  const pinKeyParts = (k: string): { staffId: string; date: string } => {
    const i = k.indexOf(":");
    return { staffId: k.slice(0, i), date: k.slice(i + 1) };
  };

  // Which non-locked, non-pinned existing cells the engine may re-solve, per the
  // chosen scope — anchored on the dates the user has touched this session.
  function pinsArray(pinsMap: Map<string, string>): ScenarioPin[] {
    return [...pinsMap].map(([k, shiftTypeId]) => ({ ...pinKeyParts(k), shiftTypeId }));
  }

  // Human-readable reason an edit was refused, for the toast. A refused keystroke
  // changes nothing on the grid, so without this it looked like the key did nothing
  // (the real cause: the staff is ineligible/unavailable for that shift on that day).
  // `serverText` is the server's own cap sentence from a 409 (RejectionError.serverText);
  // when present it is shown instead of a sentence rebuilt from the page-load rules,
  // which are exactly what the server just disagreed with.
  function describeRejection(rejected: ScenarioPinRejection[], serverText?: string): string {
    const r = rejected[0];
    const who = staffMap.get(r.staffId)?.initials ?? "Staff";
    const code = shiftTypeMap.get(r.shiftTypeId)?.code ?? "that shift";
    const day = formatDateCompact(parseDate(r.date), dateFormat);
    const more = rejected.length > 1 ? ` (+${rejected.length - 1} more)` : "";
    // Manual-cell lock: a hand-placed shift can't be changed in auto-generate mode.
    if (r.reason === "manual-locked")
      return `${who}'s ${code} on ${day} was set manually and can't be changed in auto-generate${more}`;
    // Card #174: an earlier, completed month is never changed by auto-generate.
    if (r.reason === "earlier-month")
      return `${who}'s ${code} on ${day} is in an earlier month and can't be changed by auto-generate${more}`;
    // Per-day cap: this date already holds the max allowed of this shift.
    if (r.reason === "day-full") {
      return dayFullPopoverText({
        serverText,
        code,
        cap: dayCapOf(r.shiftTypeId, r.date) ?? 0,
        dayLabel: dayKeyLabel(dayKeyOf(r.date, holidaySet)),
        day,
        more,
      });
    }
    const why =
      r.reason === "ineligible" ? `isn't eligible for ${code}` :
      r.reason === "unavailable" ? "is unavailable" :
      r.reason === "request-blocked" ? "is blocked by an approved request" :
      `can't be assigned ${code}`;
    return `${who} ${why} on ${day}${more}`;
  }

  // Anchor the rejection reason beside the offending cell — placed 1–2 cells away
  // (flipping toward whichever side has room) so it never covers the cell itself.
  // Falls back to the top-of-page toast if the cell isn't currently in the DOM.
  function showRejectAt(rejected: ScenarioPinRejection[], serverText?: string) {
    const r = rejected[0];
    anchorPopover(`${r.staffId}:${r.date}`, describeRejection(rejected, serverText), "reject");
  }

  // Anchor a popover beside a cell (same placement as showRejectAt). Falls back to
  // the top toast only if the cell isn't on screen. variant picks red vs amber.
  function anchorPopover(cellKey: string, text: string, variant: "reject" | "advisory") {
    const el = document.querySelector(`[data-cell="${cellKey}"]`) as HTMLElement | null;
    if (!el) { setRejectPopover(null); setPasteToast(text); return; }
    scrollCellIntoView(scrollRef.current, cellKey);
    const rect = el.getBoundingClientRect();
    const cw = rect.width, ch = rect.height, POP_W = 256;
    const below = rect.top < window.innerHeight * 0.5; // room below? else go above
    const right = rect.left < window.innerWidth * 0.55; // room right? else go left
    let top = below ? rect.bottom + ch : rect.top - ch * 2;
    let left = right ? rect.right + cw : rect.left - cw - POP_W;
    top = Math.max(8, Math.min(top, window.innerHeight - 72));
    left = Math.max(8, Math.min(left, window.innerWidth - POP_W - 8));
    setRejectPopover({ cellKey, text, top, left, variant });
  }

  // Per-day cap guard for NORMAL-mode edits (the engine + Live mode enforce their
  // own caps elsewhere). If applying `proposed` would place more than a shift's
  // per-day cap on a date — e.g. a second ORC/ORL/CARD/ICU — refuse the WHOLE edit
  // with the same red-border + popover used for other prohibited actions, anchored
  // on the first offending cell, and return true so the caller bails out before any
  // optimistic update or write. Counts against the current saved grid, MINUS any
  // `freed` cells the edit empties without re-pinning (e.g. a drag's drag-source
  // cell), so moving the day's only capped shift to an empty cell is allowed.
  function blockedByDayCap(proposed: DayCapCell[], freed: { staffId: string; date: string }[] = []): boolean {
    const freedKeys = new Set(freed.map((f) => `${f.staffId}:${f.date}`));
    const current: DayCapCell[] = localAssignments
      .filter((a) => !freedKeys.has(`${a.staffId}:${a.date}`))
      .map((a) => ({ staffId: a.staffId, date: a.date, shiftTypeId: a.shiftTypeId }));
    const violations = dayCapViolations(proposed, current, dayCapOf);
    if (violations.length === 0) return false;
    setLiveReject([]);
    showRejectAt(violations.map((v) => ({ ...v, reason: "day-full" as const })));
    return true;
  }

  // Returns true if the edit was applied, false if a hard-illegal pin snapped it back
  // (callers like paste use this to avoid a misleading "applied" toast).
  function liveEdit(newPins: ScenarioPin[], newFrees: ScenarioFree[]): boolean {
    const base = liveBaseInputRef.current;
    if (!base || !liveOutcome) return false;

    // Manual cells (hand-placed BEFORE entering auto-generate) are locked: the user
    // may not overwrite, move, or clear them in the sandbox. The engine already
    // refuses to RIPPLE them (freesForScope skips source "manual"), but a user's OWN
    // direct edit — a pin landing on a manual cell, or a free/drag emptying one —
    // bypassed that. Refuse it here with the same red-border + popover feedback used
    // for hard-illegal pins. Atomic: any manual hit snaps the whole edit back.
    const manualKeys = manualCellKeys(base.existingAssignments);
    const manualHit = [...newPins, ...newFrees].find((e) => manualKeys.has(`${e.staffId}:${e.date}`));
    if (manualHit) {
      const key = `${manualHit.staffId}:${manualHit.date}`;
      const hitShift = base.existingAssignments.find((a) => `${a.staffId}:${a.date}` === key)!.shiftTypeId;
      setLiveReject([]);
      showRejectAt([{ staffId: manualHit.staffId, date: manualHit.date, shiftTypeId: hitShift, reason: "manual-locked" }]);
      return false;
    }

    // Fold this edit into the accumulated pin set (a free un-pins its cell), the
    // explicit-free set (an emptied cell is freed; a re-pinned cell is un-freed), and
    // the touched-date anchor.
    const nextPins = new Map(livePinsRef.current);
    const nextFrees = new Set(liveFreesRef.current);
    for (const f of newFrees) { const k = `${f.staffId}:${f.date}`; nextPins.delete(k); nextFrees.add(k); }
    for (const p of newPins) { const k = `${p.staffId}:${p.date}`; nextPins.set(k, p.shiftTypeId); nextFrees.delete(k); }
    const nextTouched = new Set(liveTouchedRef.current);
    for (const p of newPins) nextTouched.add(p.date);
    for (const f of newFrees) nextTouched.add(f.date);

    // "limited" (#248 Option 4): free only the explicit frees + the smallest ring of
    // discretionary cells that keeps coverage whole (least churn; no PP-hours rebalance).
    // day/pp/range: free EVERYTHING in scope and let the engine re-solve it — more churn,
    // but it rebalances PP hours (the pre-Option-4 behavior).
    const outcome = liveScope === "limited"
      ? applyScenarioExpanding(base, pinsArray(nextPins), [...nextFrees].map(pinKeyParts), nextTouched, nextPins, "range")
      : applyScenario(base, pinsArray(nextPins), freesForScopeWithExplicit(base, nextPins, nextTouched, liveScope, [...nextFrees].map(pinKeyParts)));
    if (!outcome.applied) {
      // Hard-illegal pin: snap back (keep current grid + pins) and surface WHY.
      // The banner note alone was too easy to miss, so a refused keystroke read as
      // a dead key — show a toast naming the staff, shift, and day it was refused.
      setLiveReject(outcome.rejected);
      showRejectAt(outcome.rejected);
      return false;
    }
    liveUndoStack.current.push({ pins: livePinsRef.current, frees: liveFreesRef.current, touched: liveTouchedRef.current, outcome: liveOutcome });
    liveRedoStack.current = [];
    livePinsRef.current = nextPins;
    liveFreesRef.current = nextFrees;
    liveTouchedRef.current = nextTouched;
    clearReject();
    setLiveOutcome(outcome);
    return true;
  }

  // Re-solve the current pin-set at a new scope (a scope change is not an edit, so
  // it doesn't touch the undo stack — it just widens/narrows the displayed ripple).
  function changeLiveScope(scope: LiveScope) {
    setLiveScope(scope);
    const base = liveBaseInputRef.current;
    if (!base || !liveOutcome) return;
    // Re-solve the current pins at the new scope: "limited" frees minimally and widens
    // only as coverage needs; day/pp/range free everything in scope (full rebalance).
    const outcome = scope === "limited"
      ? applyScenarioExpanding(base, pinsArray(livePinsRef.current), [...liveFreesRef.current].map(pinKeyParts), liveTouchedRef.current, livePinsRef.current, "range")
      : applyScenario(base, pinsArray(livePinsRef.current), freesForScopeWithExplicit(base, livePinsRef.current, liveTouchedRef.current, scope, [...liveFreesRef.current].map(pinKeyParts)));
    if (outcome.applied) { clearReject(); setLiveOutcome(outcome); }
  }

  function liveSandboxUndo() {
    const snap = liveUndoStack.current.pop();
    if (!snap || !liveOutcome) return;
    liveRedoStack.current.push({ pins: livePinsRef.current, frees: liveFreesRef.current, touched: liveTouchedRef.current, outcome: liveOutcome });
    livePinsRef.current = snap.pins;
    liveFreesRef.current = snap.frees;
    liveTouchedRef.current = snap.touched;
    clearReject();
    setLiveOutcome(snap.outcome);
  }

  function liveSandboxRedo() {
    const snap = liveRedoStack.current.pop();
    if (!snap || !liveOutcome) return;
    liveUndoStack.current.push({ pins: livePinsRef.current, frees: liveFreesRef.current, touched: liveTouchedRef.current, outcome: liveOutcome });
    livePinsRef.current = snap.pins;
    liveFreesRef.current = snap.frees;
    liveTouchedRef.current = snap.touched;
    clearReject();
    setLiveOutcome(snap.outcome);
  }
  const liveUndoFnRef = useRef(liveSandboxUndo);
  const liveRedoFnRef = useRef(liveSandboxRedo);
  const liveEditRef = useRef(liveEdit);
  useEffect(() => { liveUndoFnRef.current = liveSandboxUndo; });
  useEffect(() => { liveRedoFnRef.current = liveSandboxRedo; });
  useEffect(() => { liveEditRef.current = liveEdit; });

  async function clearAutoScheduled() {
    if (liveMode) return;
    if (!dates.length) return;
    setAutoLoading(true);
    try {
      const res = await fetch("/api/auto-schedule", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ startDate: monthBounds.start, endDate: monthBounds.end }),
      });
      const data = await res.json();
      const removed: AssignmentData[] = data.removed;

      if (removed.length === 0) {
        setAutoLoading(false);
        return;
      }

      const undoOps: UndoOp[] = removed.map((a) => ({
        staffId: a.staffId,
        date: a.date,
        prev: a,
        next: null,
      }));

      const keys = new Set(removed.map((a) => `${a.staffId}:${a.date}`));
      setLocalAssignments((prev) => prev.filter((a) => !keys.has(`${a.staffId}:${a.date}`)));
      // Clearing auto assignments reverts the approvals they triggered back to
      // pending — keep the overlay in step.
      applyRequestDelta({ requests: data.requestChanges });

      pushUndo(undoOps);
    } catch (e) {
      console.error("Clear auto-scheduled failed:", e);
    } finally {
      setAutoLoading(false);
    }
  }

  // Day-level staffing alerts (coverage). Only days in the viewed month — the grid
  // also renders pay-period padding rows from adjacent months, which must not alert.
  const staffingAlerts = useMemo(
    () => buildAlerts(dates, dayWarnings, firstOfMonth, lastOfMonth),
    [dates, dayWarnings, firstOfMonth, lastOfMonth],
  );

  // Pay-period-hours divergence alerts. Built from the SAME ppHours / month staff
  // set the PP Totals row uses, so the modal and grid can never disagree. Each
  // staff member's divergence anchors to the pay period's end date (so a PP
  // crossing a month boundary surfaces exactly once — see buildPPHoursAlerts).
  const ppHoursAlerts = useMemo(() => {
    const entries: PPHoursEntry[] = [];
    for (const pp of sortedPPs) {
      const provHours = ppHours.get(pp.startDate);
      for (const p of monthStaff) {
        const hours = provHours?.get(p.id) ?? 0;
        const warning = checkStaffPPHours({ staff: p, pp, currentHours: hours });
        if (!warning) continue;
        entries.push({
          staffId: p.id,
          ppStartDate: pp.startDate,
          anchorDate: pp.endDate,
          hours,
          target: staffPpTarget(p.ftePercentage, p.fixedHoursPerPp, pp.targetHours) ?? 0,
          warning,
        });
      }
    }
    return buildPPHoursAlerts(entries, firstOfMonth, lastOfMonth);
  }, [sortedPPs, ppHours, monthStaff, firstOfMonth, lastOfMonth]);

  // Pending-request alerts: each still-unfulfilled (status "pending") request for a
  // visible staff member whose range touches the viewed month, surfaced as an
  // actionable to-do. Anchored/keyed in buildRequestAlerts; the message (initials +
  // description + date range) is formatted here where shift codes / dateFormat live.
  const requestAlerts = useMemo(() => {
    const visIds = new Set(monthStaff.map((p) => p.id));
    const entries: RequestAlertEntry[] = [];
    for (const r of localRequests) {
      if (r.status !== "pending" || !visIds.has(r.staffId)) continue;
      const initials = staffInitialsMap.get(r.staffId) ?? "?";
      const desc = describeRequest(r, (id) => shiftTypeMap.get(id)?.code ?? id);
      const range =
        r.startDate === r.endDate
          ? formatDate(parseDate(r.startDate), dateFormat)
          : `${formatDate(parseDate(r.startDate), dateFormat)}–${formatDate(parseDate(r.endDate), dateFormat)}`;
      entries.push({ id: r.id, startDate: r.startDate, endDate: r.endDate, message: `${initials}: ${desc} (${range})` });
    }
    return buildRequestAlerts(entries, firstOfMonth, lastOfMonth);
  }, [localRequests, monthStaff, staffInitialsMap, shiftTypeMap, dateFormat, firstOfMonth, lastOfMonth]);

  // The Alerts modal's sections (pending requests, then pay-period hours, then daily staffing).
  const alertSections = useMemo(
    () => buildAlertSections(staffingAlerts, ppHoursAlerts, requestAlerts),
    [staffingAlerts, ppHoursAlerts, requestAlerts],
  );
  // Every alert across categories; counts/severity ignore muted ones.
  const allAlerts = useMemo(() => [...requestAlerts, ...ppHoursAlerts, ...staffingAlerts], [requestAlerts, ppHoursAlerts, staffingAlerts]);

  // Muted alert keys, shared across logins (seeded server-side, kept live here).
  const [mutedKeys, setMutedKeys] = useState<Set<string>>(() => new Set(mutedAlertKeys));
  // Mute/unmute an alert: optimistic, reverts on failure. Persisted shared via
  // /api/alerts/mutes (requires schedule:edit) — only offered when canEdit.
  const toggleMute = useCallback(async (key: string) => {
    if (liveMode) return; // no persisted writes (even alert mutes) during a Live sandbox
    const wasMuted = mutedKeys.has(key);
    setMutedKeys((prev) => {
      const next = new Set(prev);
      if (wasMuted) next.delete(key); else next.add(key);
      return next;
    });
    try {
      const res = await fetch("/api/alerts/mutes", {
        method: wasMuted ? "DELETE" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ alertKey: key }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
    } catch (e) {
      console.error("Toggle alert mute failed:", e);
      setMutedKeys((prev) => {
        const next = new Set(prev);
        if (wasMuted) next.add(key); else next.delete(key);
        return next;
      });
    }
  }, [mutedKeys, liveMode]);

  // Alerts that still "count" — muted ones are silenced.
  const visibleAlerts = useMemo(() => allAlerts.filter((a) => !mutedKeys.has(a.key)), [allAlerts, mutedKeys]);
  // Hard error (red) only from zero-coverage staffing; PP-hours is always amber.
  const hasAlertError = useMemo(() => visibleAlerts.some((a) => a.type === "error"), [visibleAlerts]);
  // The dates the grid covers (pay-period aligned): the month name's hover text, so the
  // toolbar stays on one line (David, 2026-11-16).
  const shownRange = `${formatDate(parseDate(dates[0]), dateFormat)} – ${formatDate(parseDate(dates[dates.length - 1]), dateFormat)}`;

  return (
    <div
      ref={printRootRef}
      data-print-count-need={printCountNeedPx ?? undefined}
      data-print-root
      data-print-columns-view={printColumnsOnly ? "" : undefined}
      data-ud-width-mode={printColumnsOnly ? printLayout.udWidth.mode : undefined}
      data-view-no-flex={printColumnsOnly && !viewHasFlexCol ? "" : undefined}
      className={`flex-1 flex flex-col overflow-hidden ${requestMode ? "ring-2 ring-inset ring-violet-500" : ""}`}
      style={{ "--print-font": printFontStack(printLayout.fontFamily), "--print-font-size": `${printLayout.fontSize}pt`, "--print-row-h": `${printRowHeightIn(printLayout, printedDayCount)}in`, "--ud-eq-w": udEqPx != null ? `${udEqPx}px` : undefined } as React.CSSProperties}
    >
      {/* Request mode indicator — "/" toggles; letters create requests, not
          assignments (Shift=avoid, Alt=soft). */}
      {requestMode && (
        <div
          data-print-hide
          className="shrink-0 flex items-center justify-center gap-2 px-4 py-1 bg-violet-600 text-white text-xs font-semibold"
        >
          <span>REQUEST MODE — letters add requests (Shift = avoid, Alt = soft) · + approve · ! deny · ^ reset to pending · Delete removes the request (not the shift). Press “/” to exit.</span>
        </div>
      )}
      {/* Card #323: the page (paper, margin, and a shrink when the text needs it) from Settings.
          Built only from a known paper name and numbers (printPageStyle). */}
      <style media="print">{printPageStyle(printLayout, udPrint.needIn, printedDayCount)}</style>
      {/* Print-only title: the Settings header template (card #301), filled in by the
          print stamp above. */}
      <div data-print-title ref={printTitleRef} className="hidden" style={printBlockStyle(printLayout.header)} />

      {/* Toolbar */}
      <div data-print-hide className="flex items-center gap-2 px-6 py-2 bg-slate-800 border-b border-slate-700 shrink-0">
        <button
          onClick={prevMonth}
          className="px-3 py-1 text-sm bg-slate-700 hover:bg-slate-600 rounded transition-colors"
          aria-label="Previous month"
          title="Previous month"
        >
          ←
        </button>
        <button
          onClick={goToday}
          className="px-3 py-1 text-sm bg-slate-700 hover:bg-slate-600 rounded transition-colors"
          title="Jump to the current month"
        >
          Today
        </button>
        <button
          onClick={nextMonth}
          className="px-3 py-1 text-sm bg-slate-700 hover:bg-slate-600 rounded transition-colors"
          aria-label="Next month"
          title="Next month"
        >
          →
        </button>
        <div className="relative ml-4" ref={monthPickerRef}>
          <button
            onClick={() => setShowMonthPicker((v) => !v)}
            className={`${buttonClass("secondary", "small")} whitespace-nowrap`}
            title={`Showing ${shownRange}. Click to pick a month and year.`}
          >
            {MONTH_NAMES[viewMonth]} {viewYear}
          </button>
          {showMonthPicker && (
            <div className="absolute top-full left-0 mt-1 z-50 bg-slate-800 border border-slate-600 rounded-lg shadow-xl p-3 w-[240px]">
              <div className="flex items-center justify-between gap-2 mb-2">
                <button onClick={() => { clearColFocus(); setViewYear((y) => y - 1); }} className={buttonClass("secondary", "icon")} aria-label="Previous year" title="Previous year">←</button>
                <span className="text-sm font-semibold text-slate-200">{viewYear}</span>
                <button onClick={() => { clearColFocus(); setViewYear((y) => y + 1); }} className={buttonClass("secondary", "icon")} aria-label="Next year" title="Next year">→</button>
              </div>
              <div className="grid grid-cols-3 gap-1">
                {MONTH_NAMES.map((name, i) => (
                  <button
                    key={i}
                    onClick={() => { clearColFocus(); setViewMonth(i); setShowMonthPicker(false); }}
                    className={[
                      "px-2 py-1.5 text-xs rounded transition-colors",
                      i === viewMonth ? "bg-blue-600 text-white font-semibold" : "text-slate-300 hover:bg-slate-700",
                    ].join(" ")}
                  >
                    {name.slice(0, 3)}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        {/* Toolbar order: PP / RQ / Versions / Print (Show all staff trails when shown) */}
        <button
          onClick={() => setShowPPRows((v) => { const next = !v; schedSet(localStorage, "yosched:showPPRows", String(next)); return next; })}
          className={["ml-4 px-3 py-1 text-sm rounded transition-colors", showPPRows ? "bg-indigo-700 hover:bg-indigo-600 text-indigo-100" : "bg-slate-700 hover:bg-slate-600 text-slate-400"].join(" ")}
          title="Toggle pay period hour totals"
        >
          PP Totals
        </button>
        <div className="relative inline-flex gap-px">
          <button
            onClick={toggleShowRequests}
            className={["px-3 py-1 text-sm rounded-l transition-colors", showRequests ? "bg-violet-700 hover:bg-violet-600 text-violet-100" : "bg-slate-700 hover:bg-slate-600 text-slate-400"].join(" ")}
            title="Show or hide requests on the schedule (?)"
          >
            RQ{showRequests && requestFilter !== "all" ? <span className="ml-1 text-[10px] opacity-80">{REQUEST_FILTERS.find((f) => f.value === requestFilter)?.short}</span> : null}
          </button>
          <button
            onClick={() => setRequestMenuOpen((o) => !o)}
            className={["px-1.5 py-1 text-sm rounded-r border-l transition-colors", showRequests ? "bg-violet-700 hover:bg-violet-600 text-violet-100 border-violet-800" : "bg-slate-700 hover:bg-slate-600 text-slate-400 border-slate-800"].join(" ")}
            aria-label="Choose which requests to show"
            title="Choose which requests to show"
            aria-haspopup="menu"
            aria-expanded={requestMenuOpen}
          >
            ▾
          </button>
          {requestMenuOpen && (
            <>
              <div className="fixed inset-0 z-[35]" onClick={() => setRequestMenuOpen(false)} />
              <div className="absolute left-0 top-full mt-1 z-40 min-w-[150px] rounded border border-slate-600 bg-slate-800 py-1 shadow-lg" role="menu">
                {REQUEST_FILTERS.map((f) => (
                  <button
                    key={f.value}
                    role="menuitemradio"
                    aria-checked={requestFilter === f.value}
                    onClick={() => chooseRequestFilter(f.value)}
                    className={["flex w-full items-center gap-2 px-3 py-1.5 text-left text-sm transition-colors", requestFilter === f.value ? "bg-violet-700/40 text-violet-100" : "text-slate-300 hover:bg-slate-700"].join(" ")}
                  >
                    <span className="w-3 text-violet-300">{requestFilter === f.value ? "✓" : ""}</span>
                    {f.label}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>
        {/* Card #648: file changes shown on the schedule; orange with a dashed ring, never like a request. */}
        {canEdit && (
          <button
            onClick={() => (showFileChanges ? turnFileChangesOff() : setFileChangesShown(true))}
            disabled={liveMode}
            className={["relative px-3 py-1 text-sm rounded transition-colors disabled:opacity-40", showFileChanges && !liveMode ? "font-bold bg-orange-700 hover:bg-orange-600 text-orange-50 outline outline-1 outline-dashed outline-orange-300 -outline-offset-2" : "bg-slate-700 hover:bg-slate-600 text-slate-400"].join(" ")}
            title={liveMode ? "Exit Live to see file changes" : pendingView?.truncated
              ? "File merge (FM): show or hide changes from a merged file. Too many to show at once: only the first ones are shown."
              : "File merge (FM): show or hide changes from a merged file (Merge with a file → Show on the schedule)"}
          >
            FM
            {/* Card #993: how many people-and-days of this month have a waiting file change; card #1018 L4: the mockup's corner badge. */}
            {badgeText(fileMonthCount) && (
              <span data-fm-count className="pointer-events-none absolute -top-[7px] -right-[7px] rounded-full bg-[#fbbf24] px-[5px] text-[10px] font-extrabold text-[#111]">{badgeText(fileMonthCount)}</span>
            )}
          </button>
        )}
        <button
          onClick={() => setShowVersions(true)}
          disabled={liveMode}
          className="px-3 py-1 text-sm bg-slate-700 hover:bg-slate-600 disabled:opacity-50 rounded transition-colors text-slate-300 flex items-center gap-1.5"
          title={liveMode ? "Exit Live to save or restore versions" : "Save or restore versions of this month's schedule"}
        >
          Versions
          {focalVersion && (
            <span className="text-xs text-slate-400">
              · v{focalVersion.versionNumber}
              {monthModified && <span className="ml-0.5 text-amber-400" title="Unsaved edits since this version">*</span>}
            </span>
          )}
        </button>
        <div className="relative">
          <button
            ref={ioMenuButtonRef}
            onClick={() => setIoMenuOpen((o) => !o)}
            className="px-3 py-1 text-sm bg-slate-700 hover:bg-slate-600 rounded transition-colors text-slate-300"
            title="Print, export or merge with a file"
            aria-haspopup="menu"
            aria-expanded={ioMenuOpen}
          >
            Import/Export ▾
          </button>
          {ioMenuOpen && (
            <>
              <div className="fixed inset-0 z-[35]" onClick={() => setIoMenuOpen(false)} />
              <div className="absolute left-0 top-full mt-1 z-40 min-w-[180px] rounded border border-slate-600 bg-slate-800 py-1 shadow-lg" role="menu" onClick={() => setIoMenuOpen(false)}>
                <button
                  role="menuitem"
                  onClick={() => void printMonth()}
                  className="flex w-full items-center px-3 py-1.5 text-left text-sm text-slate-300 hover:bg-slate-700 disabled:opacity-50 disabled:hover:bg-transparent transition-colors"
                  title="Print this month"
                >
                  Print
                </button>
                <button
                  role="menuitem"
                  onClick={() => setExportMonth({ year: viewYear, month: viewMonth })}
                  disabled={liveMode}
                  className="flex w-full items-center px-3 py-1.5 text-left text-sm text-slate-300 hover:bg-slate-700 disabled:opacity-50 disabled:hover:bg-transparent transition-colors"
                  title={liveMode ? "Exit Live to export the saved schedule" : "Save this month, a year or a range as Excel or PDF"}
                >
                  Export…
                </button>
                <button
                  role="menuitem"
                  onClick={() => setShowMerge(true)}
                  disabled={liveMode || !canEdit}
                  className="flex w-full items-center px-3 py-1.5 text-left text-sm text-slate-300 hover:bg-slate-700 disabled:opacity-50 disabled:hover:bg-transparent transition-colors"
                  title={liveMode ? "Exit Live to merge with a file" : "Compare the schedule with an Excel or CSV file"}
                >
                  Merge with a file
                </button>
                <button
                  role="menuitem"
                  onClick={() => setShowConnector(true)}
                  disabled={!canEdit}
                  className="flex w-full items-center px-3 py-1.5 text-left text-sm text-slate-300 hover:bg-slate-700 disabled:opacity-50 disabled:hover:bg-transparent transition-colors"
                  title="Keys that let an Excel macro on your computer reach this schedule"
                >
                  Spreadsheet connector…
                </button>
              </div>
            </>
          )}
        </div>
        {pastMonth && (
          <button
            onClick={() => { clearColFocus(); setShowAllStaff((v) => !v); }}
            className={["px-3 py-1 text-sm rounded transition-colors", showAllStaff ? "bg-indigo-700 hover:bg-indigo-600 text-indigo-100" : "bg-slate-700 hover:bg-slate-600 text-slate-400"].join(" ")}
            title="Show all staff, including those with no assignments this month"
          >
            Show all staff
          </button>
        )}
        <div className="ml-auto flex items-center gap-2">
          {canEdit && (
            <>
              {selection.size > 0 && (
                <span className="text-xs text-emerald-400 font-medium">
                  {selection.size} selected
                </span>
              )}
              <button
                onClick={handleUndo}
                className="px-2 py-1 text-sm bg-slate-700 hover:bg-slate-600 rounded transition-colors text-slate-400"
                aria-label="Undo"
                title="Undo (Ctrl+Z)"
              >
                ↩
              </button>
              <button
                onClick={handleRedo}
                className="px-2 py-1 text-sm bg-slate-700 hover:bg-slate-600 rounded transition-colors text-slate-400"
                aria-label="Redo"
                title="Redo (Ctrl+Shift+Z)"
              >
                ↪
              </button>
            </>
          )}
          {/* Clear Auto — pure schedule:auto op (DELETE needs only schedule:auto),
              gated on canAuto independently of canEdit so it matches the server. */}
          {canAuto && (
            <button
              onClick={clearAutoScheduled}
              disabled={autoLoading || liveMode}
              className="px-3 py-1 text-sm bg-slate-700 hover:bg-slate-600 disabled:opacity-50 rounded transition-colors text-red-400 font-medium"
              title="Remove all auto-scheduled assignments (keeps manual entries)"
            >
              Clear Auto
            </button>
          )}
          {/* Auto-generate (the interactive scheduling sandbox). Gated on canLive
              (schedule:auto + requests:view) INDEPENDENTLY of canEdit — the engine
              flow doesn't need schedule:edit, and this is the only scheduling entry
              point, so a schedule:auto user must reach it without schedule:edit. */}
          {canLive && (
            <button
              onClick={enterLive}
              disabled={liveLoading || liveMode}
              className="px-3 py-1 text-sm bg-violet-700 hover:bg-violet-600 disabled:opacity-50 rounded transition-colors text-violet-100 font-medium"
              title="Auto-generate: fill the schedule, then edit any cell and the engine instantly re-solves the rest. Accept to save, Cancel to discard."
            >
              {liveLoading ? "Loading…" : "Auto-generate"}
            </button>
          )}
          {/* Card #343: show only the columns the print / PDF / Excel output shows (card #647: Expand / Collapse). */}
          <button
            onClick={togglePrintColumnsOnly}
            aria-pressed={printColumnsOnly}
            data-print-hide
            title={printColumnsOnly ? "Collapsed: only the columns that print (print, PDF, Excel). Click to show every column." : "Collapse to the columns that print (print, PDF, Excel)"}
            className={["px-3 py-1 text-sm rounded transition-colors", printColumnsOnly ? "bg-sky-700 hover:bg-sky-600 text-sky-100" : "bg-slate-700 hover:bg-slate-600 text-slate-400"].join(" ")}
          >
            {printColumnsOnly ? "Expand" : "Collapse"}
          </button>
          {/* Alerts — color reflects severity; opens the alerts modal. */}
          {/* Enabled whenever ANY alert exists (even if all are muted), so muted
              rows stay reachable to unmute. Active count/severity ignore muted. */}
          <button
            onClick={() => setShowAlerts(true)}
            disabled={allAlerts.length === 0}
            className={[
              "px-3 py-1 text-sm rounded transition-colors flex items-center gap-1.5 font-medium",
              allAlerts.length === 0
                ? "bg-slate-800 text-slate-600 cursor-default"
                : visibleAlerts.length === 0
                  ? "bg-slate-700 hover:bg-slate-600 text-slate-300"
                  : hasAlertError
                    ? "bg-red-700 hover:bg-red-600 text-red-100"
                    : "bg-amber-700 hover:bg-amber-600 text-amber-100",
            ].join(" ")}
            title={
              allAlerts.length === 0
                ? "No alerts for this month"
                : visibleAlerts.length === 0
                  ? `All ${allAlerts.length} alert${allAlerts.length !== 1 ? "s" : ""} muted — click to review`
                  : `${visibleAlerts.length} alert${visibleAlerts.length !== 1 ? "s" : ""} — click to review`
            }
          >
            <span className={`w-1.5 h-1.5 rounded-full ${allAlerts.length === 0 || visibleAlerts.length === 0 ? "bg-slate-500" : hasAlertError ? "bg-red-300" : "bg-amber-300"}`} />
            Alerts
            {visibleAlerts.length > 0 && <span className="text-xs opacity-80">{visibleAlerts.length}</span>}
          </button>
          {/* Help — farthest right; keystrokes, color legend, tips. */}
          <button
            onClick={() => setShowHelp(true)}
            className="px-2.5 py-1 text-sm bg-slate-700 hover:bg-slate-600 rounded transition-colors text-slate-300 font-semibold"
            title="Keyboard shortcuts, cell color legend, and help"
            aria-label="Help"
          >
            ?
          </button>
        </div>
      </div>

      {/* Card #993: the orange FM bar: what's waiting this month and Approve / Reject / Done. */}
      {barMode === "file" && fileBar && (
        <ScheduleApprovalBar
          tone="file"
          lead={<>{filesText(fileBar.files) ?? "File merge"} <span className="font-normal text-orange-300/80">· {fileBar.month}</span></>}
          pills={pendingReadState !== "ok" ? [] : [
            ...(fileBar.changes > 0 ? [{ text: fileBar.changes === 1 ? "1 change" : `${fileBar.changes} changes` }] : []),
            ...(fileBar.needChoice > 0 ? [{ text: `${fileBar.needChoice} need${fileBar.needChoice === 1 ? "s" : ""} a choice`, warn: true, title: "Approve skips these: click the small orange code in the cell to choose" }] : []),
          ]}
          note={<>
            {pendingReadState === "reading" ? "Reading file changes…"
              : pendingReadState === "failed" ? "Could not read the file changes. Turn FM off and on to try again."
              : pendingView?.truncated ? "Too many to show at once: select cells and approve a part at a time."
              : fileBar.changes === 0 && fileBar.hidden === 0 ? `No file changes waiting in ${fileBar.month}.`
              : null}
            {pendingReadState === "ok" && fileBar.hidden > 0 && <span className="ml-2">+{fileBar.hidden} in hidden columns (not included)</span>}
            {pendingReadState === "ok" && fileNotImported > 0 && (
              <span data-not-imported className="ml-2 text-slate-400" title="Cells of the files shown whose code or name is set to Don't import: YoSched did not read them.">· {fileNotImported === 1 ? "1 cell" : `${fileNotImported} cells`} not imported</span>
            )}
            {/* Card #842: how many cells "Download the merged file" will change (teal "code →" marks). */}
            {(outbound || outboundNote) && (
              <span data-out-summary className="ml-2 text-teal-300" title={outbound ? previewSummary(outbound.preview) : undefined}>
                {outboundNote ?? `File: ${changesWord(outbound!.preview.total)}${outbound!.preview.truncated ? " (not all marked)" : ""}`}
              </span>
            )}
            {/* Card #993 P5-2: the merged file's own links, if the download did not arrive. */}
            {mergeRetry.map((f) => <a key={f.url} data-merge-retry href={f.url} download={f.name} className={`ml-2 ${buttonClass("secondary", "small")}`}>{f.name}</a>)}
            {mergeNote && (
              <span data-merge-note className="ml-2 text-amber-300">
                {mergeNote}
                <button type="button" className={`ml-1 ${buttonClass("secondary", "icon")}`} aria-label="Dismiss" title="Dismiss" onClick={() => setMergeNote(null)}>×</button>
              </span>
            )}
          </>}
          // Card #993 P5-2: List (the panel under the bar) and More ▾ (Pairings moved there).
          extra={<>
            <button type="button" data-fm-list data-grid-keys-off aria-pressed={fileListOpen}
              // Card #1018 L4: the mockup's 2px orange outline while open; important beats buttonClass's focus:outline-none (review #7333).
              className={`${buttonClass("secondary", "small")}${fileListOpen ? " outline-2 outline-solid! outline-[#fb923c]" : ""}`}
              title="List the file changes of the month in the shown columns" onClick={() => setFileListOpen((o) => !o)}>List</button>
            <FmMoreMenu
              onPairings={() => setShowPairings(true)}
              onHistory={() => setShowMergeHistory(true)}
              onConnector={() => setShowConnector(true)}
              onOpen={() => void askMergeCount()}
              onOpenChange={setFmMoreOpen}
              download={mergeForm
                ? { enabled: !mergeDownloading, label: mergeDownloading ? "Making the merged file…" : `Download the merged file${mergeTotal !== null ? ` (${changesWord(mergeTotal)})` : ""}`,
                    title: `The file you showed (${mergeForm.fileLabel}) with YoSched's values as they are now`, onClick: () => void downloadMergedHere() }
                : { enabled: false, label: "Download the merged file", title: "Open Merge with a file and choose the file to download it", onClick: () => {} }}
            />
          </>}
          // An empty month (a good, whole read with nothing in the shown columns) offers only Done.
          approve={fileBarEmpty ? undefined : {
            label: fileBar.approve.label, enabled: fileBarActs.approve,
            title: `Take the file's value in these cells (+). Needs a choice: ${NEEDS_CHOICE_RULE}.${fileBar.scope === "all" ? FM_SCOPE_HINT : ""}`,
            onClick: () => void fileDecideRef.current("approve", fileBar.targets),
          }}
          reject={fileBarEmpty ? undefined : {
            label: fileBar.reject.label, enabled: fileBarActs.reject,
            title: `Keep YoSched's value in these cells and remember it for this file (!).${fileBar.scope === "all" ? FM_SCOPE_HINT : ""}`,
            onClick: () => void fileDecideRef.current("reject", fileBar.targets),
          }}
          doneTitle="Hide the file changes (FM off). They stay stored until approved or rejected."
          onDone={turnFileChangesOff}
        />
      )}
      {barMode === "file" && fileBar && fileListOpen && (
        <MergeListPanel
          rows={fileListRows}
          truncated={!!pendingView?.truncated}
          busy={fileBusy}
          codeOf={(id) => shiftTypeMap.get(id)?.code ?? "?"}
          initialsOf={(sid) => staffMap.get(sid)?.initials ?? "?"}
          nameOf={(sid) => staffMap.get(sid)?.name ?? "?"}
          // The bar's own decision for one cell; a cell that needs a choice opens it (review #7168 W2).
          onAct={(row, action) => { if (rowAction(row, action) === "choose") openFilePanel(row.key); else void fileDecideRef.current(action, [{ staffId: row.staffId, date: row.date }]); }}
          onGo={(row) => focusFileChange({ staffId: row.staffId, date: row.date })}
          onClose={() => setFileListOpen(false)}
        />
      )}

      {/* Card #993 P6: the violet RQ bar: what's pending this month and Approve / Deny / Done (FM wins when both are on). */}
      {barMode === "requests" && requestBar && requestBarUp && (
        <ScheduleApprovalBar
          tone="requests"
          lead={<>Requests <span className="font-normal text-violet-300/80">· {requestBar.month}</span></>}
          pills={requestBusy ? [] : [
            ...(requestBar.pending > 0 ? [{ text: `${requestBar.pending} pending` }] : []),
            ...(requestBar.needResolving > 0 ? [{ text: `${requestBar.needResolving} need${requestBar.needResolving === 1 ? "s" : ""} resolving`, warn: true, title: "Approving these broke a hard rule last time, so they stayed pending: approving may flag them again" }] : []),
          ]}
          note={<>
            {requestBusy ? `${requestBusy.verb} ${requestBusy.done} of ${requestBusy.total}${requestBusy.month !== requestBar.month ? ` (${requestBusy.month})` : ""}…`
              : requestBar.scope === "all" && requestBar.pending > 0 ? "The buttons act on the columns shown." : null}
            {!requestBusy && requestBar.hidden > 0 && <span className="ml-2">+{requestBar.hidden} in hidden columns (not included)</span>}
          </>}
          // While a batch runs its requests already look decided: plain labels, no counts.
          approve={{
            label: requestBusy ? "Approve" : requestBar.approve.label, enabled: requestBarActs,
            title: "Approve these pending requests (+). A request is approved as a whole, its days outside the month or selection too.",
            onClick: () => void requestApproveRef.current("approved", { cells: requestBar.targets, scope: requestBar.scope }),
          }}
          reject={{
            label: requestBusy ? "Deny" : requestBar.reject.label, enabled: requestBarActs,
            title: "Deny these pending requests (!). A request is denied as a whole, its days outside the month or selection too.",
            onClick: () => void requestApproveRef.current("declined", { cells: requestBar.targets, scope: requestBar.scope }),
          }}
          doneTitle="Hide the requests (RQ off). The RQ button or ? shows them again."
          onDone={turnRequestsOff}
        />
      )}

      {/* Live mode banner (#231). S2: parity readout + Accept/Cancel + sandbox
          revert/advance arrows (disabled until edits exist in S3). */}
      {liveMode && liveOutcome && (
        <div data-print-hide className="px-6 py-3 bg-violet-950/50 border-b border-violet-800 shrink-0">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-4">
              <span className="text-sm font-semibold text-violet-200">Auto-generate</span>
              <span className="text-xs text-violet-300/80">
                {liveRippleSet.size === 0
                  ? "matches the current grid (no changes yet)"
                  : `${liveRippleSet.size} cell${liveRippleSet.size !== 1 ? "s" : ""} changed`}
              </span>
              {liveOutcome.softWarnings.length > 0 && (
                <span className="text-xs text-amber-400" title={liveOutcome.softWarnings.join("\n")}>
                  {liveOutcome.softWarnings.length} warning{liveOutcome.softWarnings.length !== 1 ? "s" : ""}
                </span>
              )}
              {liveReject.length > 0 && (
                <span className="text-xs text-rose-300" title={liveReject.map((r) => `${r.staffId} ${r.date}: ${r.reason}`).join("\n")}>
                  ✕ edit not allowed ({liveReject.map((r) => r.reason).join(", ")})
                </span>
              )}
              {/* Ripple scope: how wide the engine may re-solve to compensate.
                  "Limited" = minimal churn (no PP-hours rebalance); the others free
                  everything in scope and rebalance hours (#248). */}
              <div className="flex items-center gap-1 text-xs">
                <span className="text-violet-300/60" title="How much of the schedule the engine may change to make room for your edit. Hand-placed and locked cells never move.">Scope of live changes:</span>
                {LIVE_SCOPES.map((val) => (
                  <button
                    key={val}
                    onClick={() => changeLiveScope(val)}
                    title={LIVE_SCOPE_HINTS[val]}
                    className={`px-1.5 py-0.5 rounded transition-colors ${liveScope === val ? "bg-violet-600 text-white" : "bg-slate-700/60 text-slate-300 hover:bg-slate-600"}`}
                  >
                    {LIVE_SCOPE_LABELS[val]}
                  </button>
                ))}
              </div>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={liveSandboxUndo}
                disabled={liveUndoStack.current.length === 0}
                className="px-2 py-1 text-sm bg-slate-700 hover:bg-slate-600 disabled:opacity-40 rounded transition-colors text-slate-300"
                aria-label="Revert"
                title="Revert (undo within this Live session) — also Ctrl+Z"
              >
                ↩
              </button>
              <button
                onClick={liveSandboxRedo}
                disabled={liveRedoStack.current.length === 0}
                className="px-2 py-1 text-sm bg-slate-700 hover:bg-slate-600 disabled:opacity-40 rounded transition-colors text-slate-300"
                aria-label="Advance"
                title="Advance (redo within this Live session) — also Ctrl+Shift+Z"
              >
                ↪
              </button>
              <button
                onClick={acceptLive}
                disabled={liveLoading}
                className="px-3 py-1 text-sm bg-violet-600 hover:bg-violet-500 disabled:opacity-50 rounded transition-colors text-white font-medium"
              >
                Accept
              </button>
              <button
                onClick={cancelLive}
                disabled={liveLoading}
                className="px-3 py-1 text-sm bg-slate-700 hover:bg-slate-600 disabled:opacity-50 rounded transition-colors text-slate-300"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="flex-1 flex overflow-hidden">
      {/* Scrollable grid area (full width — the old alerts sidebar is now a modal) */}
      <div ref={scrollRef} className="flex-1 overflow-auto">
        {/* Card #732: the Date and Day columns keep their set widths; spare window width
            goes to the staff columns (min width only). With no staff column nothing can
            take it, so the table then ends after its last column. */}
        <table className={["border-collapse text-sm", gridStaff.length > 0 ? "w-full" : ""].join(" ")}>
          <thead className="sticky top-0 z-10">
            <tr className="bg-slate-800">
              {printLayout.splitDateDay ? (
                <>
                  <th
                    data-date-col
                    className="sticky left-0 z-20 bg-slate-800 pl-2 pr-0.5 py-2 text-left text-xs font-medium text-slate-400 border-b border-slate-700"
                    style={{ width: DATE_COL_W, minWidth: DATE_COL_W }}
                  >
                    Date
                  </th>
                  <th
                    data-day-col
                    data-date-block-end
                    className="sticky z-20 bg-slate-800 pl-1 pr-2 py-2 text-left text-xs font-medium text-slate-400 border-b border-r border-slate-700"
                    style={{ left: DATE_COL_W, width: dayColW(printLayout.dayColumnFormat), minWidth: dayColW(printLayout.dayColumnFormat), "--day-col-w": `${printLayout.dayColumnFormat === "Dddd" ? PRINT_COL_IN.dayLong : PRINT_COL_IN.day}in` } as React.CSSProperties}
                  >
                    Day
                  </th>
                </>
              ) : (
                <th data-date-col data-date-block-end className="sticky left-0 z-20 bg-slate-800 px-3 py-2 text-left text-xs font-medium text-slate-400 border-b border-r border-slate-700 w-[88px] min-w-[88px]">
                  Date
                </th>
              )}
              {gridStaff.map((p) => {
                const isActiveCol = activeCol === p.id;
                const fe = fairnessData?.[p.id];
                const fColor = fe ? fairnessColor(fe.deviation.overall) : undefined;
                const fLabel = fe ? fairnessLabel(fe.deviation.overall) : undefined;
                const empLabel = p.ftePercentage != null
                  ? `${Math.round(p.ftePercentage * 100)}% FTE`
                  : p.fixedHoursPerPp != null
                    ? `${p.employmentTypeName} · ${p.fixedHoursPerPp} h/PP`
                    : p.employmentTypeName;
                // Card #221: the shift lines follow the Equity Factors settings.
                const fTooltip = columnHoverText({ name: p.name, empLabel, fte: p.ftePercentage || 1, fe, averages: fairnessAverages, codes: equityShiftCodes });
                return (
                  <th
                    key={p.id}
                    data-print-rule-hide={printHiddenIds.has(p.id) ? "" : undefined}
                    className="px-1 py-1 text-center text-xs font-medium border-b border-slate-700 min-w-[44px] transition-colors cursor-pointer bg-slate-800"
                    style={isActiveCol ? { backgroundColor: "rgba(29,78,216,0.7)" } : hoverCol === p.id ? HOVER_OUTLINE : undefined}
                    onClick={() => { clearDedFocus(); setActiveCol(activeCol === p.id ? null : p.id); }}
                    onMouseEnter={(e) => {
                      setHoverCol(p.id);
                      const rect = e.currentTarget.getBoundingClientRect();
                      setTooltip({ text: fTooltip, x: rect.left + rect.width / 2, y: rect.bottom + 4 });
                    }}
                    onMouseLeave={() => { setHoverCol(null); setTooltip(null); }}
                  >
                    {/* No !important colour utility here: print CSS forces header text
                        black, and a layered !important would beat it (a selected column
                        printed pale blue, reading as greyed out — card #173). */}
                    <span className={isActiveCol ? "text-blue-200 font-bold" : !p.isAutoScheduled ? "text-amber-400" : "text-slate-300"}>
                      {p.initials}
                    </span>
                  </th>
                );
              })}
              {/* Aggregate (additional) columns — print-only (hidden on screen, revealed
                  in print via data-other-col). Replace the old hardcoded "FB" column.
                  --agg-col-w sizes the (table-layout:fixed) column to fit the full title
                  on one line, so a long title widens the column rather than wrapping. */}
              {specialColumns.map((sc) => {
                if (sc.kind === "agg") { const c = printAggColumns[sc.col.i]; const ci = sc.col.i; return (
                <th
                  key={`agg-h-${ci}`}
                  data-other-col
                  data-ud-col=""
                  data-ud-size={udScreenSizing(printLayout.udWidth, sc.key)}
                  style={udColStyle(sc.key)}
                  className={`hidden px-1 py-1 text-center text-xs font-medium ${extraCellLines()} border-b-slate-700`}
                >
                  {c.label}
                </th>
              ); }
                if (sc.kind === "ded") { const st = dedicatedColumns[sc.col.i]; return (
                <th
                  key={`ded-h-${st.id}`}
                  title={st.name}
                  data-print-ded=""
                  data-ud-col=""
                  data-ud-size={udScreenSizing(printLayout.udWidth, sc.key)}
                  className={`px-1 py-1 text-center text-xs font-medium ${extraCellLines()} border-b-slate-700 w-[44px] min-w-[44px]`}
                  style={{ color: st.color, ...udColStyle(sc.key) }}
                >
                  {st.code}
                </th>
              ); }
                const col = countColumns[sc.col.i]; const ci = sc.col.i; return (
                <th key={`cnt-h-${ci}`} className={`px-2 py-2 text-center text-xs font-medium text-slate-400 ${extraCellLines()} border-b-slate-700 w-[32px] min-w-[32px]`}>
                  {col.label || "#"}
                </th>
              );
              })}
              {/* Card #301: print-only strip right of the table for the PP#nn labels. Its
                  width is 0 when the labels are off, so it only draws the right border. */}
              <th
                data-pp-label-col
                aria-hidden
                className="hidden"
                style={{ "--pp-label-w": PP_LABEL_W(printLayout.payPeriodLabels) } as React.CSSProperties}
              />
            </tr>
          </thead>
          <tbody>
            {rowItems.map((item) => {
              if (item.type === "pp-summary") {
                if (!showPPRows) return null;
                const { pp } = item;
                const provHours = ppHours.get(pp.startDate);
                // Screen-only: PP +/- totals never print. The printed schedule is
                // exactly one calendar month on one page, and an extra summary row
                // per pay period pushed it onto a second sheet (31 day rows are sized
                // to fill the page). data-print-hide collapses the row in @media print
                // regardless of the on-screen toggle state at the time of printing.
                return (
                  <tr key={`pp-${pp.startDate}`} data-print-hide className="bg-slate-800/80">
                    <td
                      colSpan={dateCols}
                      className="sticky left-0 z-[5] px-2 py-1.5 text-[10px] font-semibold uppercase tracking-wider border-r border-slate-700 whitespace-nowrap border-y border-y-indigo-500/60"
                      style={{ background: "#1a2340" }}
                    >
                      <span className="text-indigo-400">PP {payPeriodLabel(pp.startDate, periodLengthOf(pp)).number}</span>
                      <span className="text-slate-500 ml-1">+/–</span>
                    </td>
                    {gridStaff.map((p) => {
                      const hours = provHours?.get(p.id) ?? 0;
                      // Card #71: no target (a type without an FTE % and no fixed hours) → "–", no colour.
                      // Otherwise green on target, red under, amber over (ppDiffCell).
                      const cell = ppDiffCell(hours, staffPpTarget(p.ftePercentage, p.fixedHoursPerPp, pp.targetHours));

                      return (
                        <td
                          key={p.id}
                          data-print-rule-hide={printHiddenIds.has(p.id) ? "" : undefined}
                          className={`px-0 py-1 text-center ${staffCellLines(p.id === lastStaffId, specialColumns.length > 0)} ${PP_ROW_LINES}`}
                          onMouseEnter={(e) => showTip(setTooltip, `${p.initials}: ${cell.tip}`, e)}
                          onMouseLeave={() => setTooltip(null)}
                        >
                          <div className={`text-[10px] font-mono font-bold ${cell.colorClass}`}>
                            {cell.label}
                          </div>
                        </td>
                      );
                    })}
                    {/* Blank aggregate-column cells keep the PP-summary row aligned with the
                        day rows in print. */}
                    {specialColumns.map((sc) =>
                      sc.kind === "agg" ? (
                        <td key={`pp-${sc.key}`} data-other-col className={`hidden ${extraCellLines()} ${PP_ROW_LINES}`} />
                      ) : sc.kind === "ded" ? (
                        <td key={`pp-${sc.key}`} className={`${extraCellLines()} ${PP_ROW_LINES}`} />
                      ) : (
                        <td key={`pp-${sc.key}`} className={`px-2 py-1 text-center text-[10px] font-mono text-indigo-400/60 ${extraCellLines()} ${PP_ROW_LINES}`} />
                      ),
                    )}
                    <td data-pp-label-col aria-hidden className="hidden" />
                  </tr>
                );
              }

              const { date } = item;
              const label = formatDateLabel(date, dateFormat);
              const isWeekend = isWeekendDow(label.dow, weekendStartDow); // card #215
              const isHoliday = holidaySet.has(date);
              const isOutsideMonth = date < firstOfMonth || date > lastOfMonth;
              const isToday = todayStr !== null && date === todayStr;

              const currentPP = findPayPeriod(date, sortedPPs);
              const { isNewPP } = item;
              const ppIdx = currentPP ? sortedPPs.indexOf(currentPP) : -1;
              const ppEven = ppIdx !== -1 && ppIdx % 2 === 0;

              const dw = dayWarnings.get(date);
              const isActiveRow = activeRow === date;
              // Card #209: shading colours come from Settings (null = off).
              const printShade = rowPrintShade(isWeekend, isHoliday, dayShading);
              const holidayTint = screenHolidayTint(isHoliday, dayShading);

              return (
                <tr
                  key={date}
                  data-date={date}
                  data-weekend={isWeekend || undefined}
                  data-holiday={isHoliday || undefined}
                  data-outside-month={isOutsideMonth || undefined}
                  data-print-only={item.printOnly || undefined}
                  data-print-extra={date === printExtra || undefined}
                  data-month-last={date === printLast || undefined}
                  data-pp-start={isNewPP || undefined}
                  data-today={isToday || undefined}
                  data-print-shade={printShade ? "" : undefined}
                  style={{
                    ...(printShade ? { "--row-print-bg": printShade } : null),
                    ...(holidayTint ? { background: holidayTint } : null),
                  } as React.CSSProperties}
                  className={[
                    isOutsideMonth ? "opacity-40" : "",
                    isWeekend && !isOutsideMonth && !holidayTint ? "bg-slate-800/50" : "",
                    // Card #354: today's lines are drawn in its cells (globals.css, data-today).
                    flashDate === date ? "ring-2 ring-inset ring-amber-400 bg-amber-500/20" : "",
                    "transition-colors",
                  ].join(" ")}
                >
                  {(() => {
                    // The date block: one "Mon 6/16" cell, or (card #301, default) a DATE and a
                    // DAY cell. Both share the row-select click, hover and sticky background.
                    const cellBg = isActiveRow ? "rgba(29,78,216,0.7)" : isOutsideMonth ? "#0d1321" : holidayTint ?? (isWeekend ? "#1a2236" : "#0f172a");
                    const cellProps = {
                      onClick: () => setActiveRow(activeRow === date ? null : date),
                      onMouseEnter: (e: React.MouseEvent) => { setHoverRow(date); if (isHoliday) showTip(setTooltip, holidayNames.get(date) ?? "", e); },
                      onMouseLeave: () => { setHoverRow(null); if (isHoliday) setTooltip(null); },
                    };
                    const cellBase = { background: cellBg } as React.CSSProperties;
                    const hoverStyle = (outline: React.CSSProperties) => (!isActiveRow && hoverRow === date ? outline : null);
                    const base = `sticky z-[5] py-1 text-xs font-mono whitespace-nowrap cursor-pointer hover:brightness-125 ${DATE_CELL_LINES}`;
                    const ppTop = isNewPP ? "border-t-2 border-t-indigo-500" : "";
                    const dayClass = isActiveRow ? "text-blue-200 font-bold" : isWeekend ? "text-slate-500" : "text-slate-300";
                    const dateClass = isActiveRow ? "text-blue-200" : isOutsideMonth ? "text-slate-600" : "text-slate-400";
                    if (printLayout.splitDateDay) {
                      return (
                        <>
                          <td data-date-col className={[base, "pl-2 pr-0.5", "left-0", ppTop].join(" ")} style={{ ...cellBase, ...hoverStyle(HOVER_OUTLINE_DATE) }} {...cellProps}>
                            <span className={dateClass}>{formatDateColumn(date, printLayout.dateColumnFormat)}</span>
                          </td>
                          <td data-day-col data-date-block-end className={[base, "pl-1 pr-2", "border-r border-slate-700", ppTop].join(" ")} style={{ ...cellBase, ...hoverStyle(HOVER_OUTLINE_DAY), left: DATE_COL_W }} {...cellProps}>
                            <span className={dayClass}>{formatDayColumn(label.dow, printLayout.dayColumnFormat)}</span>
                            {fileSpot(`row:${date}`, true)}
                          </td>
                        </>
                      );
                    }
                    return (
                      <td data-date-col data-date-block-end className={[base, "px-2", "left-0 border-r border-slate-700", ppTop].join(" ")} style={{ ...cellBase, ...hoverStyle(HOVER_OUTLINE) }} {...cellProps}>
                        <span className={dayClass}>{label.day}</span>{" "}
                        <span className={dateClass}>{label.date}</span>
                        {fileSpot(`row:${date}`, true)}
                      </td>
                    );
                  })()}
                  {gridStaff.map((p) => {
                    const cellKey = `${p.id}:${date}`;
                    // In Live mode the cell shows the in-browser re-solve, not the
                    // saved assignment; isRipple flags cells the engine changed.
                    const a = liveMode ? (liveDisplayMap.get(cellKey) ?? null) : assignmentMap.get(cellKey);
                    const isRipple = liveMode && liveRippleSet.has(cellKey);
                    // Per-shift PRINT background tint (Settings → Shift Types → Print background).
                    // Carried as a --print-bg CSS var, consumed only by an @media print rule, so
                    // the on-screen cell is unchanged. null/undefined → no attribute, no tint.
                    const printBg = a ? shiftTypeMap.get(a.shiftTypeId)?.printBackgroundColor : null;
                    const isSaving = saving === cellKey;
                    const isPickerTarget = picker?.staffId === p.id && picker?.date === date;
                    const cw = cellWarnings.get(cellKey);
                    const isDragTarget = dragOver === cellKey;
                    const isDragSrc = dragSource?.staffId === p.id && dragSource?.date === date;
                    const isSelected = selection.has(cellKey);
                    const isActiveCell = activeCol === p.id && isActiveRow;
                    // Cell that just refused a shift: bright-red boundary until dismissed.
                    const isRejectCell = rejectPopover?.cellKey === cellKey;
                    const reqs = showRequests ? requestsByCell.get(cellKey) : undefined;
                    // Tooltip always sees EVERY request on the cell — independent of the
                    // RQ toggle and the status filter (those only shape the visual pills).
                    const reqsForTip = allRequestsByCell.get(cellKey);
                    const reqSummary = reqs ? summarizeCellRequests(reqs, (id) => shiftTypeMap.get(id)?.code ?? id, shiftRankOf) : null;
                    const reqCls = reqSummary ? REQ_CAT_CLASSES[reqSummary.category] : null;
                    // Approval-state treatment: approved/mixed = solid category ring,
                    // pending = faint + dimmed, denied = struck rose (overrides color).
                    const reqDenied = reqSummary?.statusKind === "denied";
                    const reqSolid = reqSummary?.statusKind === "approved" || reqSummary?.statusKind === "mixed";
                    const reqTextCls = reqDenied ? "text-rose-300 line-through decoration-rose-400/70" : reqCls?.text ?? "";
                    const reqDim = reqSummary && !reqSolid && !reqDenied ? "opacity-60" : "";
                    // Boxed request cell; selection/active/drag win.
                    const reqBox =
                      reqSummary && !isSelected && !isActiveCell && !isDragTarget && !isPickerTarget
                        ? `ring-2 ring-inset ${reqDenied ? "ring-rose-500/60" : reqSolid ? reqCls!.ring : reqCls!.ringFaint} ${reqDenied ? "bg-rose-950/25" : reqCls!.bg}`
                        : "";
                    // Empty cells get a lightweight "initials on date" tooltip on the <td>.
                    // Populated cells, requests, and the saving state render their own inner
                    // elements that carry their own tooltips, so skip those.
                    // Card #648: a pending file change on this cell (FM); none in Live mode.
                    const fileMark = fileMarks.get(cellKey);
                    const outMark = outMarks.get(cellKey);
                    const markOpens = !!fileMark && panelOpens({ canEdit, liveMode, showFileChanges }, fileMarks, cellKey);
                    const fileNotes = filePlaces.cellNotes.get(cellKey);
                    const showEmptyTip = !a && !isSaving && !reqSummary && !fileMark;

                    return (
                      <td
                        key={p.id}
                        data-cell={cellKey}
                        data-bold-cell={a && shiftTypeMap.get(a.shiftTypeId)?.boldOnSchedule ? "" : undefined}
                        data-print-bg={printBg ? "" : undefined}
                        data-print-rule-hide={printHiddenIds.has(p.id) ? "" : undefined}
                        className={[
                          `px-0.5 py-0.5 text-center ${staffCellLines(p.id === lastStaffId, specialColumns.length > 0)} relative ${canEdit ? "cursor-pointer" : "cursor-default"}`,
                          isNewPP ? "border-t-2 border-t-indigo-500" : "",
                          !ppEven ? "bg-slate-800/20" : "",
                          reqBox,
                          isPickerTarget ? "ring-1 ring-inset ring-blue-400" : "",
                          // In request mode the selection/active highlight adopts the
                          // violet of the request banner so the selection visibly
                          // belongs to the mode.
                          isSelected ? (requestMode ? "ring-2 ring-inset ring-violet-400 bg-violet-900/30" : "ring-2 ring-inset ring-emerald-400 bg-emerald-900/20") : "",
                          isDragTarget ? "ring-2 ring-inset ring-cyan-400 bg-cyan-900/20" : "",
                          isDragSrc ? "opacity-30" : "",
                          isRipple ? "ring-2 ring-inset ring-amber-400/80 bg-amber-500/10" : "",
                          !a && !isSaving ? "hover:bg-slate-700/30" : "",
                          isActiveCell ? (requestMode ? "ring-2 ring-inset ring-violet-400 z-[2]" : "ring-2 ring-inset ring-blue-400 z-[2]") : "",
                        ].join(" ")}
                        style={{
                          ...(isActiveCell ? { backgroundColor: requestMode ? "rgba(124,58,237,0.45)" : "rgba(29,78,216,0.45)" } : null),
                          ...(printBg ? { "--print-bg": printBg } : null),
                          ...(fileMark && !isSelected && !isActiveCell && !isDragTarget ? { outline: "1px dashed rgb(251 146 60)", outlineOffset: "-2px" } : null),
                          ...(isRejectCell ? { outline: `2px solid ${rejectPopover?.variant === "advisory" ? "#f59e0b" : "#ef4444"}`, outlineOffset: "-1px", zIndex: 4 } : null),
                        } as React.CSSProperties}
                        onMouseDown={(e) => handleCellMouseDown(p.id, date, e)}
                        onMouseEnter={(e) => {
                          handleCellMouseEnter(p.id, date);
                          setHoverCol(p.id);
                          setHoverRow(date);
                          if (showEmptyTip) showTip(setTooltip, cellTooltip(p.initials, date, null, reqsForTip), e);
                        }}
                        onMouseLeave={() => { setHoverCol(null); setHoverRow(null); if (showEmptyTip) setTooltip(null); }}
                        onClick={(e) => handleCellClick(p.id, date, e)}
                        onContextMenu={(e) => handleCellContextMenu(p.id, date, e)}
                        onDragOver={(e) => handleDragOver(p.id, date, e)}
                        onDragLeave={handleDragLeave}
                        onDrop={(e) => handleDrop(p.id, date, e)}
                      >
                        {a ? (
                          <div
                            draggable={canEdit && !a.isLocked}
                            onDragStart={(e) => handleDragStart(p.id, date, e)}
                            onDragEnd={handleDragEnd}
                            data-shift-code
                            data-bold-print={shiftTypeMap.get(a.shiftTypeId)?.boldOnSchedule || undefined}
                            className={[
                              "text-[11px] font-bold rounded px-1 py-0.5 leading-tight",
                              !canEdit ? "cursor-default" : a.isLocked ? "ring-1 ring-yellow-500/50 cursor-not-allowed" : "hover:brightness-125 cursor-grab active:cursor-grabbing",
                              isSaving ? "opacity-50" : "",
                            ].join(" ")}
                            style={{
                              backgroundColor: shiftTypeMap.get(a.shiftTypeId)?.isOffShift ? "transparent" : a.color + "30",
                              color: shiftTypeMap.get(a.shiftTypeId)?.isOffShift ? "#475569" : a.color,
                            }}
                            onMouseEnter={(e) => showTip(setTooltip,
                              cw && cw.length > 0
                                ? [cellTooltip(p.initials, date, a, reqsForTip), ...cw.map((w) => w.message)].join("\n")
                                : cellTooltip(p.initials, date, a, reqsForTip),
                              e)}
                            onMouseLeave={() => setTooltip(null)}
                          >
                            {a.code}
                          </div>
                        ) : isSaving ? (
                          <div className="text-[11px] text-slate-600">...</div>
                        ) : reqSummary ? (
                          // Empty cell with request(s): show the letters in category color.
                          // Card #338: requests never print.
                          <div
                            data-print-hide
                            className={`text-[10px] font-bold leading-tight ${reqTextCls} ${reqDim}`}
                            onMouseEnter={(e) => showTip(setTooltip, cellTooltip(p.initials, date, null, reqsForTip), e)}
                            onMouseLeave={() => setTooltip(null)}
                          >
                            {reqSummary.label}
                          </div>
                        ) : null}
                        {cw && <WarningDot warnings={cw} setTooltip={setTooltip} />}
                        {fileMark && (
                          // Card #648: the file's proposal, bottom-right (requests use the top-left);
                          // never printed.
                          <span
                            data-file-mark={fileMark.kind}
                            data-print-hide
                            className={`absolute bottom-0 right-0 px-0.5 text-[8px] font-bold leading-none ${fileMark.kind === "change" ? "text-orange-400" : "text-orange-300 underline decoration-dotted"} ${fileMark.matchesNow ? "opacity-50" : ""} ${markOpens ? "cursor-pointer hover:text-orange-200" : ""}`}
                            // Slice 4: a click opens the panel and never selects or edits the cell.
                            onMouseDown={(e) => { if (markOpens) e.stopPropagation(); }}
                            onClick={(e) => { if (!markOpens) return; e.stopPropagation(); openFilePanel(cellKey); }}
                            onMouseEnter={(e) => showTip(setTooltip, fileMark.tip, e)}
                            onMouseLeave={() => setTooltip(null)}
                          >
                            {fileMark.kind === "files-disagree" ? "≠" : ""}{fileMark.label}
                          </span>
                        )}
                        {outMark !== undefined && (
                          // Card #842: the merged file will hold YoSched's value here, bottom-left
                          // (the file's own proposal stays bottom-right); never printed.
                          <span
                            data-out-mark
                            data-print-hide
                            className="absolute bottom-0 left-0 px-0.5 text-[8px] font-bold leading-none text-teal-400"
                            onMouseEnter={(e) => showTip(setTooltip, `The merged file will get ${outMark === "" ? "a blank" : `"${outMark}"`} here.`, e)}
                            onMouseLeave={() => setTooltip(null)}
                          >
                            code →
                          </span>
                        )}
                        {fileNotes && (
                          // Card #648 slice 5: what the file shows here but does not import (display-only).
                          <span
                            data-file-note
                            data-print-hide
                            className="absolute bottom-0 left-0 px-0.5 text-[8px] italic leading-none text-orange-300/80"
                            onMouseEnter={(e) => showTip(setTooltip, fileNotes.map((n) => n.tip).join("\n\n"), e)}
                            onMouseLeave={() => setTooltip(null)}
                          >
                            i
                          </span>
                        )}
                        {reqSummary && a && (
                          // Assigned cell with request(s): bare corner marker (no pill) carries the tooltip.
                          // label is the shift codes when the requests are one kind (card #468), else the count.
                          // Card #338: never printed (in print the cell is position: static, so
                          // every marker would pile up in the page's top-left corner).
                          <span
                            data-print-hide
                            className={`absolute top-0 left-0 px-0.5 text-[8px] font-bold leading-none ${reqTextCls} ${reqDim}`}
                            onMouseEnter={(e) => showTip(setTooltip, cellTooltip(p.initials, date, a, reqsForTip), e)}
                            onMouseLeave={() => setTooltip(null)}
                          >
                            {reqSummary.label}
                          </span>
                        )}
                      </td>
                    );
                  })}
                  {specialColumns.map((sc) => {
                    if (sc.kind === "agg") { const c = printAggColumns[sc.col.i]; const ci = sc.col.i; return (
                    <td
                      key={`agg-b-${ci}`}
                      data-other-col
                      data-ud-col=""
                      data-ud-size={udScreenSizing(printLayout.udWidth, sc.key)}
                      style={udColStyle(sc.key)}
                      className={[
                        `hidden relative px-0.5 py-0.5 text-center text-[10px] font-semibold leading-tight break-words ${extraCellLines()}`,
                        isNewPP ? "border-t-2 border-t-indigo-500" : "",
                        !ppEven ? "bg-slate-800/20" : "",
                      ].join(" ")}
                    >
                      {(c.initialsByDate[date] ?? []).join(", ")}
                      {fileSpot(`agg:${ci}:${date}`)}
                    </td>
                  ); }
                    if (sc.kind === "ded") { const st = dedicatedColumns[sc.col.i]; const di = sc.col.i;

                    const inits = dedicatedColumnInitialsData[di]?.[date] ?? [];
                    const isEditing = canEdit && dedEdit?.shiftTypeId === st.id && dedEdit?.date === date;
                    const isDedSaving = saving === `ded-${st.id}:${date}`;
                    const isDedSelected = dedSelection?.shiftTypeId === st.id && dedSelection.dates.includes(date);
                    const isDedActive = activeDedCol === st.id && activeRow === date;
                    return (
                      <td
                        key={`ded-${st.id}`}
                        data-cell={`ded-${st.id}:${date}`}
                        data-print-ded=""
                        data-ud-col=""
                        data-ud-size={udScreenSizing(printLayout.udWidth, sc.key)}
                        data-print-bg={st.printBackgroundColor && inits.length ? "" : undefined}
                        className={[
                          // Mirror the staff cell so dedicated cells look/feel identical:
                          // faint full border (with a stronger left edge marking the section),
                          // select-none to stop native text-selection bleed, pointer cursor,
                          // and the same emerald-range / blue-active highlight rings.
                          `px-0.5 py-0.5 text-center text-[11px] font-mono font-semibold leading-tight break-words ${extraCellLines()} relative select-none`,
                          isNewPP ? "border-t-2 border-t-indigo-500" : "",
                          !ppEven ? "bg-slate-800/20" : "",
                          !isEditing ? (canEdit ? "cursor-pointer" : "cursor-default") : "",
                          !isEditing && !isDedActive && !isDedSelected ? "hover:bg-slate-700/30" : "",
                          isDedSelected ? "ring-2 ring-inset ring-emerald-400 bg-emerald-900/20" : "",
                          isDedActive ? "ring-2 ring-inset ring-blue-400 z-[2]" : "",
                        ].join(" ")}
                        style={{
                          color: st.color,
                          ...udColStyle(sc.key),
                          ...(isDedActive ? { backgroundColor: "rgba(29,78,216,0.45)" } : null),
                          ...(st.printBackgroundColor && inits.length ? { "--print-bg": st.printBackgroundColor } : null),
                        } as React.CSSProperties}
                        title={canEdit && !isEditing ? `Click to select · click again or Enter to edit (type initials for ${st.code})` : undefined}
                        onMouseDown={!isEditing ? (e) => handleDedCellMouseDown(st.id, date, e) : undefined}
                        onMouseEnter={(e) => { setHoverRow(date); if (isEditing) return; handleDedCellMouseEnter(st.id, date); if (inits.length) showTip(setTooltip, `${st.code}: ${inits.join(", ")}`, e); }}
                        onMouseLeave={() => { setHoverRow(null); if (!isEditing) setTooltip(null); }}
                        onClick={!isEditing ? (e) => handleDedCellClick(st.id, date, e) : undefined}
                      >
                        {isEditing ? (
                          <input
                            autoFocus
                            value={dedEditValue}
                            onChange={(e) => setDedEditValue(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") { e.preventDefault(); e.currentTarget.blur(); }
                              else if (e.key === "Escape") { e.preventDefault(); dedCancelRef.current = true; e.currentTarget.blur(); }
                            }}
                            onBlur={() => {
                              const cur = dedEdit;
                              const raw = dedEditValue;
                              setDedEdit(null);
                              setDedEditValue("");
                              if (dedCancelRef.current) { dedCancelRef.current = false; return; }
                              // Defensive: never mutate assignments in request mode, even if it
                              // was toggled on after the editor opened.
                              if (requestMode) { setPasteToast(dedReqModeHint); return; }
                              if (cur) void handleDedicatedEntry(cur.shiftTypeId, cur.date, raw);
                            }}
                            className="w-full bg-slate-900 text-slate-100 text-center text-[11px] font-mono rounded px-0.5 outline-none ring-1 ring-blue-400"
                            style={{ color: st.color }}
                          />
                        ) : isDedSaving ? (
                          <span className="text-slate-600">…</span>
                        ) : (
                          inits.join(", ")
                        )}
                        {fileSpot(`ded:${st.id}:${date}`)}
                      </td>
                    );
                  }
                    const counts = columnCounts[sc.col.i]; const ci = sc.col.i;
                    // Card #342: hovering the number shows the day's alerts (what turns it red).
                    const tip = countCellTip(date, dw, mutedKeys, formatDateWithWeekday(parseDate(date), dateFormat)); return (
                    <td
                      key={`cnt-${ci}`}
                      data-count-tip={tip ? "" : undefined}
                      onMouseEnter={tip ? (e) => showTip(setTooltip, tip, e) : undefined}
                      onMouseLeave={tip ? () => setTooltip(null) : undefined}
                      className={[
                        tip ? "cursor-help" : "",
                        `px-2 py-1 text-center text-xs font-mono ${extraCellLines()}`,
                        isNewPP ? "border-t-2 border-t-indigo-500" : "",
                        !ppEven ? "bg-slate-800/20" : "",
                        dw && dw.length > 0 ? "text-red-400" : "text-slate-400",
                      ].join(" ")}
                    >
                      {counts[date]}
                    </td>
                  );
                  })}
                  <td data-pp-label-col aria-hidden className="hidden">
                    {printLayout.payPeriodLabels && isNewPP && currentPP ? ppLabelText(payPeriodLabel(currentPP.startDate, periodLengthOf(currentPP)).number) : null}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      </div>

      {/* Version footer — visible on screen AND in print (shows at the bottom of
          the printed schedule). Reflects the focal month's last saved/restored version. */}
      <div
        data-version-footer
        className="shrink-0 border-t border-slate-700 bg-slate-800/60 px-6 py-1.5 text-xs text-slate-400 flex items-center gap-2 flex-wrap"
      >
        {focalVersion ? (
          <>
            <span data-print-hide className="font-semibold text-slate-200">Version {focalVersion.versionNumber}</span>
            {/* Screen-only: print shows the Settings footer line instead (card #301), whose
                {VERSION} is this version. The unsaved-edits notice became a confirm before
                printing (card #173). */}
            <span data-print-hide className="text-slate-500">·</span>
            <span data-print-hide>saved {formatDate(parseDate(focalVersion.savedAt.slice(0, 10)), dateFormat)}</span>
            {focalVersion.comment && (
              <span data-print-hide className="text-slate-500 italic truncate max-w-md" title={focalVersion.comment}>
                — {focalVersion.comment}
              </span>
            )}
            {monthModified && (
              <span data-print-hide data-version-modified className="text-amber-500 font-semibold">
                · includes unsaved edits not in this version
              </span>
            )}
          </>
        ) : (
          <span data-print-hide className="text-slate-500">No saved version for {MONTH_NAMES[viewMonth]} {viewYear}</span>
        )}
        {/* Print-only: the footer template + " - YoSched", filled in by the print stamp. */}
        <div data-print-footer ref={printFooterRef} className="hidden" style={{ ...printBlockStyle(printLayout.footer), "--pp-label-w": PP_LABEL_W(printLayout.payPeriodLabels) } as React.CSSProperties} />
      </div>

      {/* Request save error — partial/failed saves are surfaced, not silent */}
      {requestError && (
        <div
          data-print-hide
          role="alert"
          className="fixed top-4 left-1/2 -translate-x-1/2 z-[60] flex items-center gap-3 bg-red-900/90 border border-red-500/60 text-red-100 text-sm px-4 py-2 rounded-lg shadow-xl"
        >
          <span>{requestError}</span>
          <button
            onClick={() => setRequestError(null)}
            className={buttonClass("secondary", "icon")}
            aria-label="Dismiss"
            title="Dismiss"
          >
            ×
          </button>
        </div>
      )}

      {pasteToast && (
        <div
          data-print-hide
          role="status"
          className="fixed top-4 left-1/2 -translate-x-1/2 z-[60] flex items-center gap-3 bg-slate-800/95 border border-slate-600 text-slate-100 text-sm px-4 py-2 rounded-lg shadow-xl"
        >
          <span>{pasteToast}</span>
          <button
            onClick={() => setPasteToast(null)}
            className={buttonClass("secondary", "icon")}
            aria-label="Dismiss"
            title="Dismiss"
          >
            ×
          </button>
        </div>
      )}

      {/* Rejection reason anchored beside the offending cell (red), with a matching
          bright-red boundary on the cell itself; both clear on dismiss or next edit. */}
      {rejectPopover && (
        <div
          data-print-hide
          role="alert"
          style={{ top: rejectPopover.top, left: rejectPopover.left, maxWidth: 256 }}
          className={`fixed z-[70] bg-slate-900/95 border-2 text-xs font-semibold leading-snug px-3 py-2 rounded-lg shadow-xl ${rejectPopover.variant === "advisory" ? "border-amber-500 text-amber-300" : "border-red-500 text-red-400"}`}
        >
          {rejectPopover.text}
        </div>
      )}

      {/* Unified cell picker — assign shifts + make/delete requests in one popover */}
      {canEdit && picker && (
        <div data-print-hide>
          <ShiftPicker
            shiftTypes={shiftTypes}
            currentShiftTypeId={selectionCount > 1 ? null : (assignmentMap.get(`${picker.staffId}:${picker.date}`)?.shiftTypeId ?? null)}
            position={{ x: picker.x, y: picker.y }}
            onSelect={handleSelect}
            onClear={() => {
              if (selection.size > 0) {
                handleClear();
              } else if (picker) {
                handleClear({ staffId: picker.staffId, date: picker.date });
              }
            }}
            onClose={closePicker}
            warnings={pickerWarnings}
            bulkCount={selectionCount > 1 ? selectionCount : undefined}
            existingRequests={
              selectionCount > 1
                ? undefined
                : requestsForStaffDate(localRequests, picker.staffId, picker.date, { includePending: true }).map((r) => ({
                    id: r.id,
                    label: describeRequest(r, (id) => shiftTypeMap.get(id)?.code ?? id),
                    pending: r.status === "pending",
                  }))
            }
            onDeleteRequest={handleDeleteRequest}
            onSaveRequest={handleSaveRequests}
            tab={liveMode ? "assign" : (requestMode ? "request" : "assign")}
            onTabChange={(t) => { if (liveMode) return; const on = t === "request"; if (on) setShowRequests(true); setRequestMode(on); }}
            requestTargetCount={
              selectionCount > 1
                ? groupCellsIntoTargets([...selection].map((k) => { const [staffId, date] = k.split(":"); return { staffId, date }; })).length
                : 1
            }
          />
        </div>
      )}

      {/* Alerts modal — replaces the old sidebar. Click a day to jump to it. */}
      {showAlerts && (
        <div
          data-print-hide
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => setShowAlerts(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-slate-800 border border-slate-600 rounded-lg shadow-2xl w-[480px] max-h-[80vh] flex flex-col"
          >
            <div className="flex items-center gap-2 px-5 py-3 border-b border-slate-700">
              <h2 className="text-sm font-semibold text-slate-200 flex-1">
                Alerts
                <span className="ml-2 font-normal text-slate-500">{MONTH_NAMES[viewMonth]} {viewYear} · {visibleAlerts.length}</span>
              </h2>
              <button onClick={() => setShowAlerts(false)} className={buttonClass("secondary", "icon")} aria-label="Close" title="Close">×</button>
            </div>
            <div className="overflow-y-auto p-2">
              {allAlerts.length === 0 ? (
                <div className="px-3 py-6 text-center text-sm text-slate-500">No alerts for this month.</div>
              ) : (
                alertSections.map((section) => {
                  const total = section.alerts.length;
                  const active = section.alerts.filter((a) => !mutedKeys.has(a.key)).length;
                  const collapsed = collapsedAlertSections.has(section.category);
                  const groups = groupAlertsByDate(section.alerts);
                  return (
                    <div key={section.category} className="mb-2">
                      {/* Section header — click to expand/collapse. */}
                      <button
                        onClick={() => setCollapsedAlertSections((prev) => {
                          const next = new Set(prev);
                          if (next.has(section.category)) next.delete(section.category); else next.add(section.category);
                          return next;
                        })}
                        disabled={total === 0}
                        className="w-full flex items-center gap-2 px-3 py-1.5 rounded text-left hover:bg-slate-700/40 disabled:hover:bg-transparent disabled:cursor-default"
                      >
                        <span className={`text-slate-500 text-[10px] transition-transform ${collapsed || total === 0 ? "" : "rotate-90"}`}>▶</span>
                        <span className="text-xs font-semibold uppercase tracking-wider text-slate-300 flex-1">{section.title}</span>
                        {total === 0 ? (
                          <span className="text-[11px] text-slate-600">none</span>
                        ) : (
                          <span className="flex items-center gap-1.5 text-[11px]">
                            <span className={`px-1.5 py-0.5 rounded-full font-semibold ${active === 0 ? "bg-slate-700 text-slate-400" : "bg-amber-600/30 text-amber-300"}`}>{active}</span>
                            {active < total && <span className="text-slate-600">{total - active} muted</span>}
                          </span>
                        )}
                      </button>

                      {/* Section body — alerts grouped by day; the date jumps, the
                          per-alert control mutes (explicit, never the row body). */}
                      {!collapsed && total > 0 && (
                        <div className="mt-0.5">
                          {groups.map((g) => (
                            <div key={g.date} className="px-2 py-1">
                              <button
                                onClick={() => jumpToDate(g.date)}
                                className="flex items-center gap-1.5 text-xs font-semibold text-slate-200 hover:text-white"
                                title="Go to this day on the schedule"
                              >
                                {formatDate(parseDate(g.date), dateFormat)}
                                <span className="text-slate-600">↗</span>
                              </button>
                              <ul className="pl-3 mt-0.5 space-y-0.5">
                                {g.items.map((it) => {
                                  const muted = mutedKeys.has(it.key);
                                  return (
                                    <li key={it.key} className="flex items-start gap-2">
                                      {canEdit && (
                                        <button
                                          onClick={() => toggleMute(it.key)}
                                          className={`shrink-0 mt-[1px] text-[10px] px-1 py-0.5 rounded border transition-colors ${muted ? "border-slate-500 bg-slate-700 text-slate-300 hover:text-white" : "border-slate-600/60 text-slate-500 hover:border-amber-500/60 hover:text-amber-300"}`}
                                          title={muted ? "Unmute — restore this alert to the count" : "Mute — silence this alert for everyone"}
                                          aria-label={muted ? "Unmute alert" : "Mute alert"}
                                          aria-pressed={muted}
                                        >
                                          {muted ? "muted" : "mute"}
                                        </button>
                                      )}
                                      <span className={`text-[11px] leading-tight ${muted ? "text-slate-600 line-through" : it.type === "error" ? "text-red-300" : "text-amber-300/90"}`}>
                                        {it.message}
                                      </span>
                                    </li>
                                  );
                                })}
                              </ul>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      )}

      {/* Card #648 slice 4: the conflict panel of one cell's file changes. */}
      {filePanel && filePanelModel && (
        <FileChangePanelDialog
          model={filePanelModel}
          where={(() => { const [sid, d] = filePanel.key.split(":"); const who = staff.find((x) => x.id === sid); return `${who ? who.initials : "?"} on ${d}`; })()}
          busy={filePanel.busy}
          message={filePanel.message}
          onAction={handleFilePanelAction}
          onClose={() => setFilePanelState(null)}
        />
      )}
      {/* Card #648 slice 5: the people whose file changes one column cell or date row carries. */}
      {fileGroup && fileGroupOpen && (
        <FileChangeGroupDialog
          title={`File changes on ${fileGroup.place.slice(fileGroup.place.lastIndexOf(":") + 1)}`}
          rows={fileGroupKeys.map((k) => {
            const m = fileMarks.get(k)!;
            const who = staff.find((x) => x.id === k.split(":")[0]);
            return { key: k, who: who ? who.initials : "?", change: m.label, tip: m.tip };
          })}
          onPick={(k) => { setFileGroup(null); openFilePanel(k); }}
          onClose={() => setFileGroup(null)}
        />
      )}
      {/* Card #841: YoSched's own confirmation, over the panels (z-[60]). */}
      {confirmAsk && <ConfirmDialog ask={confirmAsk} onAnswer={answerConfirm} />}
      {/* Help modal — keyboard shortcuts, cell color legend, tips. */}
      {showHelp && (
        <div
          data-print-hide
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => setShowHelp(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="bg-slate-800 border border-slate-600 rounded-lg shadow-2xl w-[640px] max-h-[85vh] flex flex-col"
          >
            <div className="flex items-center gap-2 px-5 py-3 border-b border-slate-700">
              <h2 className="text-sm font-semibold text-slate-200 flex-1">Help — shortcuts &amp; legend</h2>
              <button onClick={() => setShowHelp(false)} className={buttonClass("secondary", "icon")} aria-label="Close" title="Close">×</button>
            </div>
            <div className="overflow-y-auto px-5 py-4 text-sm text-slate-300 space-y-5">
              {/* Navigation */}
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">Navigation &amp; selection</h3>
                <dl className="space-y-1">
                  {[
                    ["↑ ↓ ← →", "Move the active cell"],
                    ["Click", "Make a cell active (clears any range selection)"],
                    ["Click a selected cell", "Open the picker for the current selection"],
                    ["Shift + click", "Select a rectangular range from the anchor cell"],
                    ["Shift + drag", "Select a range by dragging"],
                    ["Ctrl / Cmd + click", "Add or remove a cell from the selection"],
                    ["Right-click", "Open the shift picker on a cell"],
                    ["Tab", "Open the shift picker on the active cell"],
                    ["Esc", "Close the picker or clear the selection"],
                  ].map(([k, d]) => (
                    <div key={k} className="flex items-start gap-3">
                      <kbd className="shrink-0 min-w-[96px] px-2 py-0.5 text-xs font-mono bg-slate-900 border border-slate-600 rounded text-slate-200">{k}</kbd>
                      <span className="text-slate-300">{d}</span>
                    </div>
                  ))}
                </dl>
              </section>

              {/* Entering shifts */}
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">Entering shifts</h3>
                <dl className="space-y-1">
                  {[
                    ["letter", "Assign the shift bound to that hotkey to the active cell / selection"],
                    ["Drag a shift", "Move an assignment to another cell"],
                    ["Delete / Backspace", "Clear the assignment(s) — or, on an ICU/CARD cell, that day's roster"],
                    ["ICU / CARD cell", "Click to select, then click again (or Enter / F2) to edit the initials"],
                    ["Ctrl / Cmd + Z", "Undo"],
                    ["Ctrl + Shift + Z  ·  Ctrl + Y", "Redo"],
                  ].map(([k, d]) => (
                    <div key={k} className="flex items-start gap-3">
                      <kbd className="shrink-0 min-w-[96px] px-2 py-0.5 text-xs font-mono bg-slate-900 border border-slate-600 rounded text-slate-200">{k}</kbd>
                      <span className="text-slate-300">{d}</span>
                    </div>
                  ))}
                </dl>
              </section>

              {/* Copy & paste */}
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">Copy &amp; paste (Excel)</h3>
                <dl className="space-y-1">
                  {[
                    ["Ctrl / Cmd + C", "Copy the selected cells to the clipboard — paste straight into Excel/Sheets"],
                    ["Ctrl / Cmd + X", "Cut: copy the selected cells, then clear them (locked cells stay). Works in Auto-generate too"],
                    ["Ctrl / Cmd + V", "Paste a block from Excel into the grid, filling down/right from the active cell"],
                    ["ICU / CARD columns", "Work like staff cells: click to select, Ctrl+C copies, Ctrl+V fills a column of initials down (sets each day's roster). Shift+click or drag selects a date range."],
                  ].map(([k, d]) => (
                    <div key={k} className="flex items-start gap-3">
                      <kbd className="shrink-0 min-w-[96px] px-2 py-0.5 text-xs font-mono bg-slate-900 border border-slate-600 rounded text-slate-200">{k}</kbd>
                      <span className="text-slate-300">{d}</span>
                    </div>
                  ))}
                </dl>
              </section>

              {/* Request mode */}
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">Request mode</h3>
                <dl className="space-y-1">
                  {[
                    ["/", "Toggle request mode (violet banner). Letters now create requests, not assignments."],
                    ["letter", "Request: want this shift"],
                    ["Shift + letter", "Request: avoid this shift"],
                    ["Alt + letter", "Request: soft (preference). Shift + Alt = soft avoid"],
                    ["+", "Approve every pending request on the cell / selection"],
                    ["!", "Deny every pending request on the cell / selection"],
                    ["^", "Reset every approved/denied request on the cell / selection back to pending"],
                    ["Delete / Backspace", "Remove the request(s) on the cell / selection"],
                    ["?", "Show or hide the request overlay (the RQ button)"],
                  ].map(([k, d]) => (
                    <div key={k} className="flex items-start gap-3">
                      <kbd className="shrink-0 min-w-[96px] px-2 py-0.5 text-xs font-mono bg-slate-900 border border-slate-600 rounded text-slate-200">{k}</kbd>
                      <span className="text-slate-300">{d}</span>
                    </div>
                  ))}
                </dl>
              </section>

              {/* Shift hotkey legend (dynamic) */}
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">Shift hotkeys</h3>
                <div className="grid grid-cols-2 gap-x-6 gap-y-1">
                  {shiftTypes.filter((st) => st.hotkey).map((st) => (
                    <div key={st.id} className="flex items-center gap-2">
                      <kbd className="shrink-0 w-6 text-center px-1 py-0.5 text-xs font-mono bg-slate-900 border border-slate-600 rounded text-slate-200">{st.hotkey!.toUpperCase()}</kbd>
                      <span className="w-9 text-center text-[11px] font-bold rounded px-1 py-0.5" style={{ backgroundColor: st.isOffShift ? "transparent" : st.color + "30", color: st.isOffShift ? "#475569" : st.color }}>{st.code}</span>
                      <span className="text-xs text-slate-400 truncate">{st.name}</span>
                    </div>
                  ))}
                  {shiftTypes.every((st) => !st.hotkey) && (
                    <span className="text-xs text-slate-500">No shift hotkeys configured.</span>
                  )}
                </div>
              </section>

              {/* Cell color legend */}
              <section>
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400 mb-2">Cell colors</h3>
                <div className="space-y-2">
                  <p className="text-[11px] text-slate-500">Assigned shifts use each shift&apos;s own color:</p>
                  <div className="grid grid-cols-3 gap-x-4 gap-y-1">
                    {shiftTypes.map((st) => (
                      <div key={st.id} className="flex items-center gap-2">
                        <span className="w-8 text-center text-[11px] font-bold rounded px-1 py-0.5" style={{ backgroundColor: st.isOffShift ? "transparent" : st.color + "30", color: st.isOffShift ? "#475569" : st.color }}>{st.code}</span>
                        <span className="text-[11px] text-slate-400 truncate">{st.name}{st.isOffShift ? " (off)" : ""}</span>
                      </div>
                    ))}
                  </div>
                  <p className="text-[11px] text-slate-500 pt-1">Request overlay (ring + letters) — kind sets the color:</p>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                    {([
                      { label: "want", desc: "Wants the shift", c: REQ_CAT_CLASSES.want },
                      { label: "avoid", desc: "Wants to avoid", c: REQ_CAT_CLASSES.restricted },
                      { label: "leave", desc: "Leave request", c: REQ_CAT_CLASSES.leave },
                      { label: "off", desc: "Off request", c: REQ_CAT_CLASSES.off },
                      { label: "mixed", desc: "Multiple kinds", c: REQ_CAT_CLASSES.mixed },
                    ]).map(({ label, desc, c }) => (
                      <div key={label} className="flex items-center gap-2">
                        <span className={`w-6 h-5 rounded ring-2 ring-inset ${c.ring} ${c.bg}`} />
                        <span className={`text-[11px] font-semibold ${c.text}`}>{label}</span>
                        <span className="text-[11px] text-slate-500 truncate">{desc}</span>
                      </div>
                    ))}
                  </div>
                  <p className="text-[11px] text-slate-500 pt-1">…and the box shows its approval state (toggle with the RQ ▾ menu):</p>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                    <div className="flex items-center gap-2">
                      <span className="w-6 h-5 rounded ring-2 ring-inset ring-emerald-400 bg-emerald-900/15" />
                      <span className="text-[11px] text-slate-400 truncate">Solid ring = approved</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="w-6 h-5 rounded ring-2 ring-inset ring-emerald-400/40 bg-emerald-900/15 opacity-60" />
                      <span className="text-[11px] text-slate-400 truncate">Faint ring = pending</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="w-6 h-5 rounded ring-2 ring-inset ring-rose-500/60 bg-rose-950/25" />
                      <span className="text-[11px] text-slate-400 truncate">Struck rose = denied</span>
                    </div>
                  </div>
                  <p className="text-[11px] text-slate-500 pt-1">Cell states:</p>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                    {[
                      ["ring-2 ring-inset ring-yellow-500/70", "Locked assignment"],
                      ["bg-emerald-900/40", "Auto-schedule suggestion"],
                      ["ring-2 ring-inset ring-emerald-400 bg-emerald-900/20", "Selected (normal mode)"],
                      ["ring-2 ring-inset ring-violet-400 bg-violet-900/30", "Selected (request mode)"],
                      ["ring-2 ring-inset ring-blue-400", "Active cell (normal mode)"],
                      ["ring-2 ring-inset ring-violet-400", "Active cell (request mode)"],
                    ].map(([cls, desc]) => (
                      <div key={desc} className="flex items-center gap-2">
                        <span className={`w-6 h-5 rounded ${cls}`} />
                        <span className="text-[11px] text-slate-400 truncate">{desc}</span>
                      </div>
                    ))}
                    <div className="flex items-center gap-2">
                      <span className="w-6 h-5 rounded bg-slate-900 relative"><span className="absolute top-0.5 right-0.5 w-1.5 h-1.5 rounded-full bg-red-500" /></span>
                      <span className="text-[11px] text-slate-400 truncate">Warning dot: red = error, amber = warning</span>
                    </div>
                  </div>
                </div>
              </section>
            </div>
            {canViewManual && (
              <div className="border-t border-slate-700 px-5 py-3 shrink-0">
                <a
                  href={`${BASE_PATH}/manual`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 text-sm text-blue-400 hover:text-blue-300"
                >
                  <span aria-hidden>📖</span>
                  Open the full user manual
                  <span aria-hidden className="text-xs">↗</span>
                </a>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Card #993 P3c-2: the Pairings list. A change applies the next time a file is shown. */}
      {showPairings && (
        <MergePairingsDialog staff={staff} shiftTypes={shiftTypes} onClose={() => setShowPairings(false)} />
      )}

      {/* Card #993 P5-2: the merge history and Undo, from the FM bar's More menu. An Undo changes the
          schedule: the page reloads, never over a Live sandbox opened meanwhile. */}
      {showMergeHistory && (
        <MergeHistoryDialog onClose={() => setShowMergeHistory(false)}
          onUndone={mergeUndone} />
      )}

      {showConnector && <ConnectorDialog onClose={() => setShowConnector(false)} />}

      {/* Card #611: Merge with a file (read only in this release). */}
      {showMerge && !liveMode && (
        <MergeFileDialog
          onClose={() => setShowMerge(false)}
          onStaged={(r) => { setFileChangesShown(true); setFileRefresh((n) => n + 1); if (r.first) goToFileChange(r.first); const note = stagedMergeNote(r); if (note) setMergeNote(note); }}
          onPreview={(p) => { outboundSeq.current++; outboundAsked.current = p ? assignmentMap : null; setOutbound(p); setOutboundNote(null); if (p) setFileChangesShown(true); dropMergeForm(); if (p) setMergeForm({ rebuild: p.rebuild, fileLabel: "the file" }); }}
          onMergeForm={(f) => { dropMergeForm(); setMergeForm(f); }}
          onUndone={mergeUndone}
          staff={staff}
          shiftTypes={shiftTypes}
        />
      )}

      {/* Versions panel */}
      {exportMonth && !liveMode && (
        <ExportDialog
          yearChoices={exportYearChoices([...localAssignments.map((a) => a.date), ...payPeriods.map((pp) => pp.startDate)], todayDate.getFullYear())}
          currentMonth={exportMonth}
          templates={{ year: exportFileName, month: exportFileNameMonth, range: exportFileNameRange }}
          // The SAVED schedule (never a Live sandbox), copied at the Export click.
          // Card #312: the input AND the months' hashes are frozen together at the click,
          // from the same cells; versions from the server apply to that frozen input only.
          prepare={(scope: ExportScope) => {
            const input = scheduleInputRef.current(false);
            if (!autoVersionOn) return Promise.resolve({ ok: true as const, input });
            // Card #655: only the scope's months (a range may cross years).
            const wanted = new Set(scopeMonths(scope).map((ym) => `${ym.year}-${ym.month}`));
            const byMonth = new Map<string, { staffId: string; date: string; shiftTypeId: string; isLocked: boolean }[]>();
            for (const a of localAssignments) {
              const [y, m] = a.date.split("-").map(Number);
              const k = `${y}-${m - 1}`;
              if (!wanted.has(k)) continue;
              const list = byMonth.get(k) ?? [];
              list.push({ staffId: a.staffId, date: a.date, shiftTypeId: a.shiftTypeId, isLocked: a.isLocked });
              byMonth.set(k, list);
            }
            const months = scopeMonths(scope).map((ym) => ({ ...ym, hash: hashSnapshot(byMonth.get(`${ym.year}-${ym.month}`) ?? []) }));
            return prepareYearExport({
              mode: autoVersionMode,
              input,
              months,
              currentOf: (y, m) => currentVersionMapRef.current.get(`${y}-${m}`) ?? null,
              confirm: (t) => window.confirm(t),
              ensure: async (ms) => {
                const out = await ensureVersions("export", autoVersionComment("export", new Date(), dateFormat, zone, scopeLabel(scope)))(ms);
                if (out.ok) adoptVersions(out.versions);
                return out;
              },
            });
          }}
          onClose={() => setExportMonth(null)}
        />
      )}
      {showVersions && (
        <div
          data-print-hide
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={closeVersions}
        >
          <div
            ref={versionsPanelRef}
            onClick={(e) => e.stopPropagation()}
            className="bg-slate-800 border border-slate-600 rounded-lg shadow-2xl w-[520px] max-h-[80vh] flex flex-col"
          >
            {changesView ? (
              /* --- Changes view for a single version --- */
              <>
                <div className="flex items-center gap-2 px-5 py-3 border-b border-slate-700">
                  <button
                    onClick={() => setChangesView(null)}
                    className={buttonClass("secondary", "icon")}
                    aria-label="Back to versions"
                    title="Back"
                  >
                    ←
                  </button>
                  <h2 className="text-sm font-semibold text-slate-200 flex-1 min-w-0 truncate">
                    Changes in v{changesView.version.versionNumber}
                    {changesView.data && !changesView.loading && (
                      <span className="ml-2 font-normal text-slate-500">
                        {changesView.data.previousVersionNumber != null
                          ? `since v${changesView.data.previousVersionNumber}`
                          : "first version of this month"}
                      </span>
                    )}
                  </h2>
                  <button
                    onClick={closeVersions}
                    className={buttonClass("secondary", "icon")}
                    aria-label="Close"
                    title="Close"
                  >
                    ×
                  </button>
                </div>

                {changesView.data && !changesView.loading && changesView.data.summary.total > 0 && (
                  <div className="px-5 py-2 border-b border-slate-700 text-xs flex items-center gap-3 flex-wrap">
                    <span className="text-slate-300 font-medium">
                      {changesView.data.summary.total} change{changesView.data.summary.total !== 1 ? "s" : ""}
                    </span>
                    {changesView.data.summary.added > 0 && <span className="text-emerald-400">{changesView.data.summary.added} added</span>}
                    {changesView.data.summary.removed > 0 && <span className="text-red-400">{changesView.data.summary.removed} removed</span>}
                    {changesView.data.summary.changed > 0 && <span className="text-amber-400">{changesView.data.summary.changed} changed</span>}
                    {changesView.data.summary.locked > 0 && <span className="text-slate-400">{changesView.data.summary.locked} lock</span>}
                  </div>
                )}

                <div className="overflow-y-auto flex-1">
                  {changesView.loading && (
                    <div className="px-5 py-6 text-sm text-slate-500 text-center">Loading…</div>
                  )}
                  {!changesView.loading && changesView.data?.changes.length === 0 && (
                    <div className="px-5 py-6 text-sm text-slate-500 text-center">
                      Identical to the previous version — no schedule changes.
                    </div>
                  )}
                  {!changesView.loading && changesView.data?.changes.map((c, i) => (
                    <div key={i} className="px-5 py-1.5 border-b border-slate-700/40 flex items-center gap-3 text-xs">
                      <span className="w-10 shrink-0 text-slate-500 tabular-nums">{formatDateCompact(parseDate(c.date), dateFormat)}</span>
                      <span className="w-9 shrink-0 font-semibold text-slate-300 truncate" title={c.staffId}>
                        {staffInitialsMap.get(c.staffId) ?? "—"}
                      </span>
                      <span className="flex items-center gap-1.5 min-w-0 flex-wrap">
                        {c.kind === "added" && (
                          <><span className="text-emerald-400 font-bold">+</span><ShiftChip st={shiftTypeMap.get(c.shiftTypeId)} /></>
                        )}
                        {c.kind === "removed" && (
                          <><span className="text-red-400 font-bold">−</span><span className="opacity-50"><ShiftChip st={shiftTypeMap.get(c.shiftTypeId)} /></span></>
                        )}
                        {c.kind === "changed" && (
                          <><ShiftChip st={shiftTypeMap.get(c.fromShiftTypeId)} /><span className="text-slate-500">→</span><ShiftChip st={shiftTypeMap.get(c.toShiftTypeId)} /></>
                        )}
                        {c.kind === "locked" && (
                          <><ShiftChip st={shiftTypeMap.get(c.shiftTypeId)} /><span className="text-slate-400">{c.isLocked ? "🔒 locked" : "🔓 unlocked"}</span></>
                        )}
                      </span>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              /* --- Version list --- */
              <>
                <div className="flex items-center justify-between px-5 py-3 border-b border-slate-700">
                  <h2 className="text-sm font-semibold text-slate-200">
                    Versions — {MONTH_NAMES[viewMonth]} {viewYear}
                  </h2>
                  <button
                    onClick={closeVersions}
                    className={buttonClass("secondary", "icon")}
                    aria-label="Close"
                    title="Close"
                  >
                    ×
                  </button>
                </div>

                {canEdit && (
                  <div className="px-5 py-3 border-b border-slate-700 flex items-center gap-2">
                    <input
                      value={versionComment}
                      onChange={(e) => setVersionComment(e.target.value)}
                      onKeyDown={(e) => { if (e.key === "Enter" && !versionBusy) saveVersion(); }}
                      placeholder="Optional comment…"
                      maxLength={200}
                      className="flex-1 px-2.5 py-1.5 text-sm bg-slate-900 border border-slate-600 rounded text-slate-200 placeholder-slate-500 focus:outline-none focus:border-blue-500"
                    />
                    <button
                      onClick={saveVersion}
                      disabled={versionBusy}
                      className="px-3 py-1.5 text-sm bg-blue-600 hover:bg-blue-500 disabled:opacity-50 rounded text-white font-medium whitespace-nowrap"
                    >
                      Save version
                    </button>
                  </div>
                )}

                <div className="overflow-y-auto flex-1">
                  {versionsLoading && (
                    <div className="px-5 py-6 text-sm text-slate-500 text-center">Loading…</div>
                  )}
                  {!versionsLoading && versionList && versionList.length === 0 && (
                    <div className="px-5 py-6 text-sm text-slate-500 text-center">
                      No versions saved for this month yet.
                    </div>
                  )}
                  {!versionsLoading && versionList?.map((v) => (
                    <div
                      key={v.id}
                      className="px-5 py-2.5 border-b border-slate-700/50 flex items-center gap-3 hover:bg-slate-700/30"
                    >
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-sm font-semibold text-slate-200">v{v.versionNumber}</span>
                          {v.isCurrent && (
                            <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-emerald-700/50 text-emerald-300">current</span>
                          )}
                          {v.isAutoBackup && (
                            <span className="text-[10px] uppercase tracking-wide px-1.5 py-0.5 rounded bg-slate-600/50 text-slate-400">auto-backup</span>
                          )}
                        </div>
                        <div className="text-xs text-slate-500 mt-0.5">
                          {formatDate(zonedCalendarDate(new Date(v.createdAt), zone), dateFormat)} · {formatClock(new Date(v.createdAt), zone)}
                        </div>
                        {v.comment && (
                          <div className="text-xs text-slate-400 italic mt-0.5 truncate" title={v.comment}>{v.comment}</div>
                        )}
                      </div>
                      <button
                        onClick={() => openChanges(v)}
                        className="px-2.5 py-1 text-xs bg-slate-700 hover:bg-slate-600 rounded text-slate-200 whitespace-nowrap"
                        title="Show what changed since the previous version"
                      >
                        Changes
                      </button>
                      {canEdit && (
                        <button
                          onClick={() => restoreVersion(v)}
                          disabled={versionBusy || (v.isCurrent && !monthModified)}
                          className="px-2.5 py-1 text-xs bg-slate-700 hover:bg-slate-600 disabled:opacity-40 rounded text-slate-200 whitespace-nowrap"
                          title={v.isCurrent && !monthModified ? "This is the current state" : "Restore this version"}
                        >
                          Restore
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {tooltip && (
        // Card #338: a hover tooltip open at print time never prints.
        <div
          data-print-hide
          data-grid-tooltip
          ref={(el) => {
            if (!el) return;
            const w = el.offsetWidth;
            const h = el.offsetHeight;
            const pad = 8;
            let left = tooltip.x - w / 2;
            let top = tooltip.y;
            if (left + w + pad > window.innerWidth) left = window.innerWidth - w - pad;
            if (left < pad) left = pad;
            if (top + h + pad > window.innerHeight) top = tooltip.y - h - 8;
            el.style.left = `${left}px`;
            el.style.top = `${top}px`;
          }}
          className="fixed z-50 px-2.5 py-1.5 text-[11px] leading-relaxed text-slate-200 bg-slate-800 border border-slate-600 rounded shadow-xl whitespace-pre-wrap pointer-events-none w-max max-w-xs"
          style={{ left: -9999, top: -9999 }}
        >
          {tooltip.text}
        </div>
      )}
    </div>
  );
}
