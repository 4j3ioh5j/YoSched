/**
 * Card #648 slice 2: how a pending file change looks on a schedule cell (the grid's "FM" marks).
 * Never drawn like a request: its own label ("→ N" / "→ blank"), a tooltip
 * "Now D · File N · last agreed X", its own mark for a file that disagrees with itself, and one
 * "files disagree" mark when two files propose different values for one person and day (listed in
 * the files' order: name, then import id, as the server sends the imports).
 * "Now" is what the page shows (the grid may have changed since the server read it).
 */
import type { Proposal } from "./merge-proposal";

export type PendingView = {
  imports: { id: string; fileId: string; fileLabel: string; fileName: string; stagedAt: string; stagedBy: string;
    /** Card #993 P3c: cells not read because of Don't import (absent from an older server). */
    notImported?: number }[];
  cells: {
    id: string; importId: string; staffId: string; date: string; class: string; proposal: Proposal; proposalKey: string;
    baselineKnown: boolean; baseline: string | null; yoschedAtStage: string | null; dedIds: string[]; revision: string;
    /** The live cell when the server read it, and its version (decide checks against it). */
    now: string | null; version: string | null; changedSince: boolean;
  }[];
  notes: { id: string; importId: string; kind: string; columnId: string | null; staffId: string | null; date: string; detail: unknown }[];
  truncated: boolean;
  /** Card #1015: approving a change only YoSched made needs the cell's choice (Settings › File merge
   *  "Changed only in YoSched" is not Take the file's). Absent from an older server: ask. */
  askYoschedOnly?: boolean;
  /** Card #1019: per kind of difference, whether approving needs the cell's choice (Settings › File
   *  merge: every pick but Take the file's). Absent from a server before #1019: that server's rules. */
  asks?: MergeAsks;
};
/** Card #1019: per kind of difference (classed against the page now), whether approving the file's value asks. */
export type MergeAsks = { yoschedOnly: boolean; fileOnly: boolean; conflict: boolean; firstSync: boolean };

/** The asks of a view; a server before card #1019 sends none: its rules exactly (both-sides
 *  conflicts ask, changes only in YoSched ask unless it said otherwise, the rest never). */
export function viewAsks(view: Pick<PendingView, "asks" | "askYoschedOnly">): MergeAsks {
  return view.asks ?? { conflict: true, yoschedOnly: view.askYoschedOnly ?? true, fileOnly: false, firstSync: false };
}
type Cell = PendingView["cells"][number];

export type FileMark = {
  kind: "change" | "conflict" | "files-disagree";
  label: string;
  tip: string;
  /** The pending cells behind the mark, in the files' order. */
  cells: Cell[];
  matchesNow: boolean;
  changedSince: boolean;
  /** Card #1019: the view's asks (viewAsks); absent (a mark built elsewhere): conflicts and changes only in YoSched ask. */
  asks?: MergeAsks;
};

const proposalText = (p: Proposal, code: (id: string | null) => string, or: string) =>
  p.kind === "shift" ? code(p.id) : p.kind === "none" ? "blank" : p.values.map(code).join(or);

/** Marks keyed like grid cells: `${staffId}:${date}`. */
export function fileChangeMarks(view: PendingView, codeOf: (id: string) => string, nowOf: (staffId: string, date: string) => string | null): Map<string, FileMark> {
  const code = (id: string | null) => (id ? codeOf(id) : "blank");
  const order = new Map(view.imports.map((i, n) => [i.id, n]));
  const label = new Map(view.imports.map((i) => [i.id, i.fileLabel]));
  const byCell = new Map<string, Cell[]>();
  for (const c of view.cells) {
    if (!order.has(c.importId)) continue;
    const k = `${c.staffId}:${c.date}`;
    byCell.set(k, [...(byCell.get(k) ?? []), c]);
  }
  const marks = new Map<string, FileMark>();
  const asks = viewAsks(view);
  for (const [k, list] of byCell) {
    const cells = [...list].sort((a, b) => order.get(a.importId)! - order.get(b.importId)!);
    const first = cells[0];
    const now = nowOf(first.staffId, first.date);
    // Changed since the upload by the time of the server's read, or on this page since (review #3829).
    const changedSince = cells.some((c) => c.changedSince || c.now !== now);
    const agreed = first.baselineKnown ? `last agreed ${code(first.baseline)}` : "last agreed: nothing yet";
    const since = changedSince ? `\nChanged in YoSched since the upload: now ${code(now)}` : "";
    const files = [...new Set(cells.map((c) => label.get(c.importId)!))].join(", ");
    if (new Set(cells.map((c) => c.proposalKey)).size > 1) {
      const lines = cells.map((c) => `${label.get(c.importId)}: ${proposalText(c.proposal, code, " or ")}`);
      marks.set(k, { kind: "files-disagree", label: `→ ${cells.length} files`, cells, matchesNow: false, changedSince, asks, tip: `Files disagree\nNow ${code(now)} · ${lines.join(" · ")} · ${agreed}${since}` });
      continue;
    }
    const p = first.proposal;
    if (p.kind === "options") {
      marks.set(k, { kind: "conflict", label: `→ ${proposalText(p, code, "/")}`, cells, matchesNow: false, changedSince, asks, tip: `The file disagrees with itself (${files})\nNow ${code(now)} · File ${proposalText(p, code, " or ")} · ${agreed}${since}` });
      continue;
    }
    const matchesNow = p.kind === "shift" ? now === p.id : now === null;
    // Card #1015: the file still holds the last agreed value; only YoSched changed it since.
    const fv = p.kind === "shift" ? p.id : null;
    const onlyYoSched = first.baselineKnown && fv === first.baseline && now !== fv ? "\nYoSched changed this since the file last agreed; the file still has the old value" : "";
    marks.set(k, {
      kind: "change", label: `→ ${proposalText(p, code, "/")}`, cells, matchesNow, changedSince, asks,
      tip: `File change (${files})\nNow ${code(now)} · File ${proposalText(p, code, "/")} · ${agreed}${matchesNow ? "\nYoSched already has this" : ""}${onlyYoSched}${since}`,
    });
  }
  return marks;
}
