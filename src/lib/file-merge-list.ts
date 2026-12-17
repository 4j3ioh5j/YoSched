/**
 * Card #993 P5-2: the List panel under the orange FM bar. Pure.
 *
 * Its rows are the bar's own set: the file changes (FM marks) of the shown month in the shown
 * columns, so the panel and the bar's counts can't disagree (fileBarModel counts these rows).
 * Sorted by date, then column order. "Conflicts" are the rows that need a choice to approve, by the
 * decision's own rule (needsChoice: kind conflict, files that disagree, and since card #1019 a change
 * of a kind Settings › File merge asks about, which is kind "change": review #7168 W2). "Warnings" are rows whose live
 * cell changed since the Show, or that already match the file.
 */
import type { FileMark } from "./file-change-marks";
import { askedReason, conflictNow, needsChoice, yoschedOnlyNow } from "./file-change-decide";

export type ListFilter = "all" | "conflicts" | "warnings";

/** Card #1028: what needs a choice before Approve, in the words Settings › File merge uses (card #1019:
 *  every kind of change set to Ask each time asks; a file that disagrees with itself always does). */
export const NEEDS_CHOICE_RULE = "files that disagree, and the kinds of change set to Ask each time in Settings › File import";

export type ListRow = {
  /** The grid cell key, `${staffId}:${date}`. */
  key: string;
  staffId: string;
  date: string;
  mark: FileMark;
  /** What the page shows in the cell now. */
  now: string | null;
  /** Whether ✓ (approve) and ✕ (reject) need a choice instead of a plain decision. */
  choice: { approve: boolean; reject: boolean };
  warning: boolean;
  reason: string;
};

/** The most rows the panel lists at once. */
export const LIST_MAX = 500;

const splitKey = (k: string) => { const i = k.lastIndexOf(":"); return { staffId: k.slice(0, i), date: k.slice(i + 1) }; };
const pad = (n: number) => String(n).padStart(2, "0");

/** The reason of a plain change (nothing to warn about): the List box leaves it out (mockup M3 rev 6). */
export const PLAIN_REASON = "Changed in the file";

function reasonOf(m: FileMark, now: string | null): string {
  if (m.kind === "files-disagree") return "The files disagree";
  if (m.kind === "conflict") return "The file disagrees with itself";
  if (m.cells.some((x) => conflictNow(x, now))) return "YoSched changed it too";
  if (m.cells.some((x) => yoschedOnlyNow(x, now))) return "Only YoSched changed it";
  // Card #1019: a first merge or a change only in the file that Settings › File merge asks about.
  const asked = askedReason(m, now);
  if (asked) return asked;
  if (m.changedSince) return "Changed since shown";
  if (m.matchesNow) return "Already matches";
  return PLAIN_REASON;
}

export function listRows(o: {
  marks: ReadonlyMap<string, FileMark>;
  year: number;
  /** 0-based. */
  month: number;
  /** The shown columns, in their order. */
  shownStaffIds: readonly string[];
  nowOf: (staffId: string, date: string) => string | null;
}): ListRow[] {
  const days = new Date(Date.UTC(o.year, o.month + 1, 0)).getUTCDate();
  const first = `${o.year}-${pad(o.month + 1)}-01`;
  const last = `${o.year}-${pad(o.month + 1)}-${pad(days)}`;
  const col = new Map(o.shownStaffIds.map((id, i) => [id, i]));
  const rows: ListRow[] = [];
  for (const [key, mark] of o.marks) {
    const { staffId, date } = splitKey(key);
    if (date < first || date > last || !col.has(staffId)) continue;
    const now = o.nowOf(staffId, date);
    rows.push({
      key, staffId, date, mark, now,
      choice: { approve: needsChoice(mark, now, "approve"), reject: needsChoice(mark, now, "reject") },
      warning: mark.changedSince || mark.matchesNow,
      reason: reasonOf(mark, now),
    });
  }
  rows.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : col.get(a.staffId)! - col.get(b.staffId)!));
  return rows;
}

export function listCounts(rows: readonly ListRow[]): Record<ListFilter, number> {
  return { all: rows.length, conflicts: rows.filter((r) => r.choice.approve).length, warnings: rows.filter((r) => r.warning).length };
}

export function filterRows(rows: readonly ListRow[], f: ListFilter): ListRow[] {
  return f === "all" ? [...rows] : rows.filter((r) => (f === "conflicts" ? r.choice.approve : r.warning));
}

/** What ✓ / ✕ on a row does: decide it like the bar does, or open the cell's choice (it needs one). */
export function rowAction(r: ListRow, action: "approve" | "reject"): "decide" | "choose" {
  return r.choice[action] ? "choose" : "decide";
}

/** "X → CALL": what the cell holds now, then the mark's own "→ …". */
export function rowChange(r: ListRow, codeOf: (id: string) => string): string {
  return `${r.now ? codeOf(r.now) : "blank"} ${r.mark.label}`;
}

/** Card #1018 L5: the same change in two parts, for the box's "<s>now</s> → <b>new</b>" (mockup M3). */
export function rowParts(r: ListRow, codeOf: (id: string) => string): { now: string; next: string } {
  return { now: r.now ? codeOf(r.now) : "blank", next: r.mark.label.replace(/^→\s*/, "") };
}
