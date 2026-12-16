/**
 * Card #993 slice P6: the violet requests (RQ) bar under the toolbar, the same bar file merge (FM)
 * has in orange. What is pending this month and what its Approve / Deny buttons act on.
 *
 * Counts are requests, not cells: a request is decided as a whole (card #841). The buttons act on
 * the selection's pending requests, else on the month's in the shown columns; a lone active cell is
 * not a selection (as FM).
 */
import { selectAllKeys } from "./approval-bar";
import { monthLabel } from "./file-merge-bar";

type Req = { id: string; staffId: string; startDate: string; endDate: string; status: string; flaggedReason?: string | null };

const pad = (n: number) => String(n).padStart(2, "0");
const splitKey = (k: string) => { const i = k.lastIndexOf(":"); return { staffId: k.slice(0, i), date: k.slice(i + 1) }; };

function monthSpan(year: number, month: number): { first: string; last: string } {
  const days = new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
  return { first: `${year}-${pad(month + 1)}-01`, last: `${year}-${pad(month + 1)}-${pad(days)}` };
}

/** Pending requests show on the grid only under these RQ filters; under the others nothing is decided here. */
export function filterShowsPending(requestFilter: string): boolean {
  return requestFilter === "all" || requestFilter === "pending";
}

export type RequestBarModel = {
  month: string;
  /** Pending requests with a day this month in a shown column. */
  pending: number;
  /** Of the requests the buttons act on, how many are flagged "needs resolving" (card #67). */
  needResolving: number;
  /** Pending requests with days this month only in columns not shown (never acted on by "all"). */
  hidden: number;
  scope: "all" | "selected";
  /** The cells the buttons act on. */
  targets: { staffId: string; date: string }[];
  approve: { label: string; count: number };
  reject: { label: string; count: number };
};

export function requestBarModel(o: {
  requests: readonly Req[];
  year: number;
  month: number;
  shownStaffIds: readonly string[];
  selection: ReadonlySet<string>;
  requestFilter: string;
}): RequestBarModel {
  const shown = new Set(o.shownStaffIds);
  const { first, last } = monthSpan(o.year, o.month);
  const showsPending = filterShowsPending(o.requestFilter);
  const pendingReqs = showsPending ? o.requests.filter((r) => r.status === "pending") : [];
  const covering = (staffId: string, date: string) =>
    pendingReqs.filter((r) => r.staffId === staffId && r.startDate <= date && date <= r.endDate);

  // The month's cells in shown columns holding a pending request (the old Select all).
  const monthKeys = selectAllKeys("requests", {
    year: o.year, month: o.month, shownStaffIds: o.shownStaffIds, fileMarkKeys: [],
    requests: pendingReqs, requestFilter: o.requestFilter,
  });
  const inMonth = (r: Req) => r.startDate <= last && r.endDate >= first;
  const monthIds = new Set(pendingReqs.filter((r) => shown.has(r.staffId) && inMonth(r)).map((r) => r.id));
  const hidden = new Set(pendingReqs.filter((r) => !shown.has(r.staffId) && inMonth(r)).map((r) => r.id)).size;

  // The selection's cells (shown columns, any shown day) that hold a pending request.
  const selected = [...o.selection].filter((k) => {
    const { staffId, date } = splitKey(k);
    return shown.has(staffId) && covering(staffId, date).length > 0;
  });
  const scope: RequestBarModel["scope"] = selected.length > 0 ? "selected" : "all";
  const keys = scope === "selected" ? selected : [...monthKeys];
  const targets = keys.map(splitKey);
  const ids = new Set<string>();
  for (const t of targets) for (const r of covering(t.staffId, t.date)) ids.add(r.id);
  const needResolving = pendingReqs.filter((r) => ids.has(r.id) && !!r.flaggedReason).length;
  const n = ids.size;
  return {
    month: monthLabel(o.year, o.month),
    pending: monthIds.size,
    needResolving,
    hidden,
    scope,
    targets,
    approve: { label: scope === "selected" ? `Approve ${n} selected` : `Approve all ${n}`, count: n },
    reject: { label: scope === "selected" ? `Deny ${n} selected` : "Deny all", count: n },
  };
}

/** The bar shows only while something is pending this month, or the selection holds a pending request. */
export function requestBarShown(m: Pick<RequestBarModel, "pending" | "scope">): boolean {
  return m.pending > 0 || m.scope === "selected";
}

/**
 * Card #841 / #998: the note after a decision that reached past the cells acted on (a request is
 * decided as a whole). The bar's all-of-the-month batch names its own month (captured when it
 * started: the page may show another month by the time it ends); a selection says the selection.
 * Null when nothing reached past the cells, and for a reset to pending.
 */
export function wholeDecisionText(target: string, beyond: number, scope: "all" | "selected" | undefined, month: string): string | null {
  if (beyond <= 0 || (target !== "approved" && target !== "declined")) return null;
  const what = beyond === 1 ? "1 request" : `${beyond} requests`;
  const days = beyond === 1 ? "its days" : "their days";
  return `${target === "approved" ? "Approved" : "Denied"} ${what} as a whole, including ${days} outside ${scope === "all" ? month : "the selection"}.`;
}
