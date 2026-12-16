/**
 * Card #648 slice 3: what an Approve or Reject on the grid's file-change marks (FM) sends. Pure.
 * Like requests: the selected cells (or the active one), "+" approves and "!" rejects. A choice is
 * never made for the user: Approve skips a file that disagrees with itself (it needs one of its
 * values), a change both sides made since they last agreed (classed against what the page shows
 * NOW, not what the upload saw: review #3841), and files that disagree with each other; Reject
 * skips only files that disagree with each other (one file at a time). The skipped marks are
 * counted, so the page can say they need a choice. One request per upload, at most DECIDE_MAX
 * decisions each (more are split).
 */
import type { FileMark } from "./file-change-marks";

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

/**
 * Card #993 P5-2 (review #7168 W2): whether a mark needs a choice for this action, the one rule
 * behind the decision, the bar's counts, the List's Conflicts filter and its ✓ / ✕ routing. A
 * change both sides made since they last agreed is kind "change" but needs a choice to approve.
 */
export function needsChoice(m: FileMark, now: string | null, action: "approve" | "reject"): boolean {
  return m.kind === "files-disagree" || (action === "approve" && (m.kind === "conflict" || m.cells.some((x) => conflictNow(x, now))
    // Card #1015: taking the file's old value over YoSched's own change needs the choice too (unless Settings say Take the file's).
    || ((m.askYoschedOnly ?? true) && m.cells.some((x) => yoschedOnlyNow(x, now)))));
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
