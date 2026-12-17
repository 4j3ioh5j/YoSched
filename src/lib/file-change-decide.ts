/**
 * Card #648 slice 3: what an Approve or Reject on the grid's file-change marks (FM) sends. Pure.
 * Like requests: the selected cells (or the active one), "+" approves and "!" rejects. A choice is
 * never made for the user: Approve skips a file that disagrees with itself (it needs one of its
 * values), a change whose kind Settings › File merge does not set to Take the file's (card #1019;
 * classed against what the page shows NOW, not what the upload saw: review #3841), and files that
 * disagree with each other; Reject
 * skips only files that disagree with each other (one file at a time). The skipped marks are
 * counted, so the page can say they need a choice. One request per upload, at most DECIDE_MAX
 * decisions each (more are split).
 */
import type { FileMark, MergeAsks } from "./file-change-marks";

export type FileDecision = { cellId: string; revision: string; action: "approve" | "reject" | { option: number }; version: string | null };
export type FileCompetitor = { importId: string; cellId: string; proposalKey: string; revision: string };
/** One decide request: one upload's decisions, and the choices the panel showed (slice 4). */
export type FileBatch = { importId: string; decisions: FileDecision[]; conflictAck?: string[]; choiceAck?: boolean; competitors?: FileCompetitor[] };
export type FilePlan = { batches: FileBatch[]; needChoice: number };
type Target = { staffId: string; date: string };

/** The most decisions one request carries (the server refuses more). */
export const DECIDE_MAX = 500;

/** The cells a key or button acts on: the selection, else the active cell. */
export function targetCells(selection: ReadonlySet<string>, activeCol: string | null, activeRow: string | null): Target[] {
  return selection.size > 0
    ? [...selection].map((k) => { const [staffId, date] = k.split(":"); return { staffId, date }; })
    : activeCol && activeRow ? [{ staffId: activeCol, date: activeRow }] : [];
}

/**
 * Whether "+" / "!" act on file changes. Never both on one key press (review #3841): with FM on
 * and a file change in a target cell, the keys decide file changes only; otherwise requests only.
 */
export function fileKeysTarget(on: boolean, marks: ReadonlyMap<string, FileMark>, cells: readonly Target[]): boolean {
  return on && cells.some((c) => marks.has(`${c.staffId}:${c.date}`));
}

/** Both sides changed since they last agreed, as the page shows it now (no agreed value: unknown, not a conflict). */
export function conflictNow(x: FileMark["cells"][number], now: string | null): boolean {
  if (!x.baselineKnown || x.proposal.kind === "options") return false;
  const f = x.proposal.kind === "shift" ? x.proposal.id : null;
  return now !== f && now !== x.baseline && f !== x.baseline;
}

/** Card #1015: the file still holds the last agreed value and the page shows something else: only YoSched changed it. */
export function yoschedOnlyNow(x: FileMark["cells"][number], now: string | null): boolean {
  if (!x.baselineKnown || x.proposal.kind === "options") return false;
  const f = x.proposal.kind === "shift" ? x.proposal.id : null;
  return f === x.baseline && now !== f;
}

/** Card #1019: the page shows the last agreed value and the file proposes another: only the file changed it. */
export function fileOnlyNow(x: FileMark["cells"][number], now: string | null): boolean {
  if (!x.baselineKnown || x.proposal.kind === "options") return false;
  const f = x.proposal.kind === "shift" ? x.proposal.id : null;
  return now === x.baseline && f !== now;
}

/** Card #1019: nothing agreed with the file yet, and the page shows something else than the file: a first merge. */
export function firstSyncNow(x: FileMark["cells"][number], now: string | null): boolean {
  if (x.baselineKnown || x.proposal.kind === "options") return false;
  const f = x.proposal.kind === "shift" ? x.proposal.id : null;
  return f !== now;
}

/** The mark's asks; a mark built without them asks where a server before card #1019 asked. */
const asksOf = (m: FileMark): MergeAsks => m.asks ?? { conflict: true, yoschedOnly: true, fileOnly: false, firstSync: false };

/**
 * Card #993 P5-2 (review #7168 W2): whether a mark needs a choice for this action, the one rule
 * behind the decision, the bar's counts, the List's Conflicts filter and its ✓ / ✕ routing.
 * Card #1019: approving asks for each kind of difference, classed against the page now, that
 * Settings › File merge does not set to Take the file's (the view's asks; decide checks it again).
 */
export function needsChoice(m: FileMark, now: string | null, action: "approve" | "reject"): boolean {
  if (m.kind === "files-disagree") return true;
  if (action !== "approve") return false;
  if (m.kind === "conflict") return true;
  const a = asksOf(m);
  return m.cells.some((x) => (a.conflict && conflictNow(x, now)) || (a.yoschedOnly && yoschedOnlyNow(x, now))
    || (a.fileOnly && fileOnlyNow(x, now)) || (a.firstSync && firstSyncNow(x, now)));
}

/** Card #1019: why a plain change asks before approving (null: it does not, or another reason comes first). */
export function askedReason(m: FileMark, now: string | null): string | null {
  if (m.kind !== "change") return null;
  const a = asksOf(m);
  if (a.firstSync && m.cells.some((x) => firstSyncNow(x, now))) return "Nothing agreed with the file yet";
  if (a.fileOnly && m.cells.some((x) => fileOnlyNow(x, now))) return "Changed in the file (Settings › File import ask)";
  return null;
}

export function planFileDecisions(marks: ReadonlyMap<string, FileMark>, cells: readonly Target[], action: "approve" | "reject", nowOf: (staffId: string, date: string) => string | null): FilePlan {
  const by = new Map<string, FileDecision[]>();
  let needChoice = 0;
  const seen = new Set<string>();
  for (const c of cells) {
    const k = `${c.staffId}:${c.date}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const m = marks.get(k);
    if (!m) continue;
    if (needsChoice(m, nowOf(c.staffId, c.date), action)) { needChoice++; continue; }
    for (const x of m.cells) {
      const list = by.get(x.importId) ?? [];
      list.push({ cellId: x.id, revision: x.revision, action, version: x.version });
      by.set(x.importId, list);
    }
  }
  const batches: FilePlan["batches"] = [];
  for (const [importId, list] of by) for (let i = 0; i < list.length; i += DECIDE_MAX) batches.push({ importId, decisions: list.slice(i, i + DECIDE_MAX) });
  return { batches, needChoice };
}

/** A rule warning's text from its id ("kind|staff|date|message"); soft ids are shown as they are. */
export function warningText(id: string): string {
  const parts = id.split("|");
  return parts.length >= 4 ? parts.slice(3).join("|") : id;
}

/** The page's summary of one decision. */
export function decidedText(r: { approved?: number; rejected?: number; alreadyMatched?: number }, needChoice: number): string {
  const n = (x: number | undefined, one: string, many: string) => (x ? `${x} ${x === 1 ? one : many}` : "");
  return [
    n(r.approved, "file change approved", "file changes approved"),
    n(r.rejected, "file change rejected", "file changes rejected"),
    n(r.alreadyMatched, "already matched YoSched", "already matched YoSched"),
    needChoice ? `${needChoice} need${needChoice === 1 ? "s" : ""} a choice (click the mark)` : "",
  ].filter(Boolean).join(" · ") || "No file change to decide in the selected cells.";
}
