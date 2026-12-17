/**
 * Card #648 slice 4: the conflict panel for one schedule cell's file changes (an FM mark). Pure.
 * It shows the last agreed value, YoSched's value now and each file's value (or each value of a
 * file that disagrees with itself), and offers:
 *   - Keep YoSched's: rejects every file's change in the cell ("YoSched is right"), one request per
 *     upload;
 *   - Take the file's / Take <file>'s / Take <value>: approves that value. The request carries the
 *     panel's choice of it over YoSched's value as shown (conflictAck, bound on the server by the
 *     cell's version), and, where files disagree, every OTHER file's cell exactly as shown
 *     (competitors, choiceAck). Only the chosen file's cells are decided: the other file's cell is
 *     never touched (review #3813); its next decide is classed against the new value.
 * What it shows is what it acknowledges (review #3850): "YoSched now" is the value of the read the
 * cells' versions come from. If the page shows another value (the cell changed in another tab),
 * it says so and offers no choice until the page is reloaded.
 */
import { askedReason, conflictNow, yoschedOnlyNow, type FileBatch, type FileDecision } from "./file-change-decide";
import type { FileMark } from "./file-change-marks";
import type { Proposal } from "./merge-proposal";

type Cell = FileMark["cells"][number];
export type PanelAction = { id: string; label: string; batches: FileBatch[] };
export type PanelModel = { title: string; lines: { label: string; value: string }[]; actions: PanelAction[]; notice?: string };

const proposalText = (p: Proposal, code: (id: string | null) => string) =>
  p.kind === "shift" ? code(p.id) : p.kind === "none" ? code(null) : p.values.map(code).join(" or ");

/** One request per upload, in the mark's (files') order. */
function perImport(cells: readonly Cell[], action: (c: Cell) => FileDecision["action"], extra: (importId: string) => Omit<FileBatch, "importId" | "decisions">): FileBatch[] {
  const by = new Map<string, FileDecision[]>();
  for (const c of cells) by.set(c.importId, [...(by.get(c.importId) ?? []), { cellId: c.id, revision: c.revision, action: action(c), version: c.version }]);
  return [...by].map(([importId, decisions]) => ({ importId, decisions, ...extra(importId) }));
}

export function panelModel(mark: FileMark, pageNow: string | null, code: (id: string | null) => string, fileOf: (importId: string) => string): PanelModel {
  const first = mark.cells[0];
  // The value the versions were read with (one read: every cell of the mark agrees, or it is out of step).
  const now = first.now;
  const inStep = mark.cells.every((c) => c.now === now) && now === pageNow;
  const groups = new Map<string, Cell[]>();
  for (const c of mark.cells) groups.set(c.proposalKey, [...(groups.get(c.proposalKey) ?? []), c]);
  const label = (cells: readonly Cell[]) => [...new Set(cells.map((c) => fileOf(c.importId)))].join(", ");
  const disagree = mark.kind === "files-disagree";

  const title = disagree ? "Files disagree"
    : mark.kind === "conflict" ? "The file disagrees with itself"
    : mark.cells.some((c) => conflictNow(c, now)) ? "YoSched and the file both changed here since they last agreed"
    : mark.cells.some((c) => yoschedOnlyNow(c, now)) ? "YoSched changed this since it last agreed with the file"
    : askedReason(mark, now) ?? "File change";
  const lines = [
    { label: "Last agreed", value: first.baselineKnown ? code(first.baseline) : "nothing yet" },
    { label: "YoSched now", value: code(now) },
    ...[...groups.values()].map((cells) => ({ label: label(cells), value: proposalText(cells[0].proposal, code) })),
  ];

  if (!inStep) {
    return { title, lines, actions: [], notice: `This cell changed after the page was loaded (the page shows ${code(pageNow)}; it is now ${code(now)}). Reload the page to decide here.` };
  }
  const actions: PanelAction[] = [{ id: "keep", label: `Keep YoSched's (${code(now)})`, batches: perImport(mark.cells, () => "reject", () => ({})) }];
  for (const [key, cells] of groups) {
    // The panel's choice: this value over YoSched's as shown; where files disagree, over every other file's cell as shown.
    const others = mark.cells.filter((c) => c.proposalKey !== key);
    const extra = (importId: string): Omit<FileBatch, "importId" | "decisions"> => ({
      conflictAck: cells.filter((c) => c.importId === importId).map((c) => c.id),
      ...(disagree ? { choiceAck: true, competitors: others.map((c) => ({ importId: c.importId, cellId: c.id, proposalKey: c.proposalKey, revision: c.revision })) } : {}),
    });
    const whose = disagree ? `Take ${label(cells)}'s` : "Take the file's";
    const p = cells[0].proposal;
    if (p.kind !== "options") {
      actions.push({ id: `take:${key}`, label: `${whose} (${proposalText(p, code)})`, batches: perImport(cells, () => "approve", extra) });
      continue;
    }
    // Each value once, sent as its place in each cell's own list.
    for (const v of [...new Set(p.values)]) {
      actions.push({
        id: `take:${key}:${v ?? "-"}`,
        label: disagree ? `${whose} ${code(v)}` : `Take ${code(v)}`,
        batches: perImport(cells, (c) => ({ option: (c.proposal as Extract<Proposal, { kind: "options" }>).values.indexOf(v) }), extra),
      });
    }
  }
  return { title, lines, actions };
}

/** Whether a click on a cell's mark opens the panel. */
export function panelOpens(s: { canEdit: boolean; liveMode: boolean; showFileChanges: boolean }, marks: ReadonlyMap<string, FileMark>, key: string): boolean {
  return s.canEdit && !s.liveMode && s.showFileChanges && marks.has(key);
}
