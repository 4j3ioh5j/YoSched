/**
 * Card #993 slice P4: the orange file-merge (FM) bar on the schedule, the count on the FM button,
 * and FM turning itself on when a month with waiting file changes opens. Pure.
 *
 * The bar's buttons act on the explicit selection when it holds a file change ("Approve 3
 * selected"), else on every file change of the shown month in the shown columns ("Approve all 4").
 * A lone active cell is not a selection here (the + / ! keys still act on it). The counts use the
 * same rule as the decision itself (planFileDecisions), so a button never offers what it skips.
 */
import type { FileMark, PendingView } from "./file-change-marks";
import { planFileDecisions } from "./file-change-decide";
import { selectAllKeys } from "./approval-bar";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad = (n: number) => String(n).padStart(2, "0");

export function monthLabel(year: number, month: number): string {
  return `${MONTHS[month]} ${year}`;
}

function monthSpan(year: number, month: number): { first: string; last: string } {
  const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return { first: `${year}-${pad(month + 1)}-01`, last: `${year}-${pad(month + 1)}-${pad(days)}` };
}

const splitKey = (k: string) => { const i = k.lastIndexOf(":"); return { staffId: k.slice(0, i), date: k.slice(i + 1) }; };

/**
 * The FM button's count: the people-and-days of the viewed month with a waiting file change, every
 * column (hidden ones too). Null when there is no read to count from. `truncated`: the server sent
 * only the first ones, so the count is a floor ("N+").
 */
export function pendingMonthCount(view: PendingView | null, year: number, month: number): { count: number; truncated: boolean } | null {
  if (!view) return null;
  const { first, last } = monthSpan(year, month);
  const keys = new Set<string>();
  const imports = new Set(view.imports.map((i) => i.id));
  for (const c of view.cells) if (imports.has(c.importId) && c.date >= first && c.date <= last) keys.add(`${c.staffId}:${c.date}`);
  return { count: keys.size, truncated: view.truncated };
}

/** The FM button's badge text, or null for no badge. */
export function badgeText(c: { count: number; truncated: boolean } | null): string | null {
  if (!c || c.count === 0) return null;
  return c.truncated ? `${c.count}+` : String(c.count);
}

/**
 * Whether FM turns itself on now. Once per arrival at a month (a page load or a month change, each
 * with its own number, so A → B → A is three arrivals): only from a read STARTED during this
 * arrival (never a cached or late read of an earlier visit), only while FM is off. An arrival in
 * Live, or for someone who may not edit, is used up without turning FM on (leaving Live is not an
 * arrival). The caller marks the arrival handled when `handled`, so turning FM off sticks until
 * the next arrival.
 */
export function autoOnDecision(s: {
  arrival: number;
  handled: number | null;
  /** The arrival during which the shown read was started, or null with no read. */
  readArrival: number | null;
  count: { count: number } | null;
  fmOn: boolean;
  liveMode: boolean;
  canEdit: boolean;
}): { turnOn: boolean; handled: boolean } {
  if (s.handled === s.arrival) return { turnOn: false, handled: false };
  if (!s.canEdit || s.liveMode) return { turnOn: false, handled: true };
  if (s.readArrival !== s.arrival || !s.count) return { turnOn: false, handled: false };
  return { turnOn: !s.fmOn && s.count.count > 0, handled: true };
}

/**
 * What the bar can say about the month. Only a successful read of exactly the shown days may say
 * "no file changes"; a read on its way, a failed one, or a cut-short one never does.
 */
export type BarRead = "reading" | "failed" | "ok";

/**
 * Whether the bar's buttons may act. Never while a decision is on its way, never without a good
 * read; "all" never acts on a cut-short read (it would leave out changes the page never got).
 */
export function barActions(m: Pick<FileBarModel, "scope" | "approve" | "reject">, read: BarRead, truncated: boolean, busy: boolean): { approve: boolean; reject: boolean } {
  const ok = !busy && read === "ok" && !(truncated && m.scope === "all");
  return { approve: ok && m.approve.count > 0, reject: ok && m.reject.count > 0 };
}

/**
 * Whether the bar offers only Done: a good, whole read with nothing waiting in the month's shown
 * columns and no selected cell holding a change. A selected change on a shown day outside the
 * month (the pay period's edge days) keeps its buttons.
 */
export function barOnlyDone(m: Pick<FileBarModel, "scope" | "changes">, read: BarRead, truncated: boolean): boolean {
  return read === "ok" && !truncated && m.scope === "all" && m.changes === 0;
}

export type FileBarModel = {
  month: string;
  /** Names of the files with changes this month, in the server's order. */
  files: string[];
  /** File changes this month in the shown columns. */
  changes: number;
  /** Of those (or of the selection's), how many Approve skips because they need a choice. */
  needChoice: number;
  /** File changes this month in columns not shown (counted, never acted on by the bar). */
  hidden: number;
  scope: "all" | "selected";
  /** The cells the bar's Approve / Reject act on. */
  targets: { staffId: string; date: string }[];
  approve: { label: string; count: number };
  reject: { label: string; count: number };
};

export function fileBarModel(o: {
  marks: ReadonlyMap<string, FileMark>;
  year: number;
  month: number;
  shownStaffIds: readonly string[];
  selection: ReadonlySet<string>;
  nowOf: (staffId: string, date: string) => string | null;
  imports: PendingView["imports"];
}): FileBarModel {
  const { first, last } = monthSpan(o.year, o.month);
  const shown = new Set(o.shownStaffIds);
  const monthKeys = selectAllKeys("file", { year: o.year, month: o.month, shownStaffIds: o.shownStaffIds, fileMarkKeys: o.marks.keys(), requests: [], requestFilter: "all" });
  let hidden = 0;
  const importIds = new Set<string>();
  for (const [k, m] of o.marks) {
    const { staffId, date } = splitKey(k);
    if (date < first || date > last) continue;
    for (const c of m.cells) importIds.add(c.importId);
    if (!shown.has(staffId)) hidden++;
  }
  const selected = [...o.selection].filter((k) => o.marks.has(k));
  const scope: FileBarModel["scope"] = selected.length > 0 ? "selected" : "all";
  const keys = scope === "selected" ? selected : [...monthKeys];
  const targets = keys.map(splitKey);
  const ap = planFileDecisions(o.marks, targets, "approve", o.nowOf);
  const rj = planFileDecisions(o.marks, targets, "reject", o.nowOf);
  const approveCount = keys.length - ap.needChoice;
  const rejectCount = keys.length - rj.needChoice;
  return {
    month: monthLabel(o.year, o.month),
    files: o.imports.filter((i) => importIds.has(i.id)).map((i) => i.fileLabel || i.fileName),
    changes: monthKeys.size,
    needChoice: ap.needChoice,
    hidden,
    scope,
    targets,
    approve: { count: approveCount, label: scope === "selected" ? `Approve ${approveCount} selected` : `Approve all ${approveCount}` },
    reject: { count: rejectCount, label: scope === "selected" ? `Reject ${rejectCount} selected` : "Reject all" },
  };
}

/** "a.xlsx", "a.xlsx + 1 more", or null with no file. */
export function filesText(files: readonly string[]): string | null {
  if (files.length === 0) return null;
  return files.length === 1 ? files[0] : `${files[0]} + ${files.length - 1} more`;
}
