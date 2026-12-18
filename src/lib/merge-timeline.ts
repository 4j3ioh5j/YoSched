/**
 * Card #1030 S4: one file's timeline for one month — what was imported (when, by whom, the differences
 * it found), what was decided (when, by whom), what was exported and when an export was marked as saved.
 * Read only, in one snapshot. Every read covers only the month and is bounded by ids (no per-cell OR:
 * card #1034); each list stops at a limit and says so (review #7447 W3).
 *
 * The journals and what they can tell (review #7447 W1/W2):
 * - a pending cell's status is its outcome: approved, agreed (the file's value was YoSched's already),
 *   rejected, superseded (a newer import of the file replaced it) or pending. An Undo of a decision puts
 *   the cells of the CURRENT import back to pending and clears who decided them;
 * - a decide run that is not undone is counted from the cells that name it; an undone one only has its
 *   stored counts for the whole import (its month share cannot be rebuilt: the rejection journal also
 *   holds clears), so those are sent as such;
 * - an import closes when a decide run leaves nothing pending (closedByRunId), when a newer import of the
 *   file replaces it (its pending cells become superseded), or at once when it had nothing to decide.
 * User ids are never sent; who decided is the deciding run's name.
 * What a listed event shows never depends on another event being listed (card #1036): decision counts, a Show
 * run's import, an import's agreements and how a marking as saved was made are each looked up by id.
 */
import type { Prisma } from "@/generated/prisma/client";
import { chunks } from "./merge-keyed";

export const TIMELINE_IMPORTS_MAX = 100;
export const TIMELINE_RUNS_MAX = 200;
export const TIMELINE_EXPORTS_MAX = 100;
export const TIMELINE_CELLS_MAX = 5_000;

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** The month's first and last day, or null for anything but YYYY-MM. */
export function monthBounds(month: unknown): { first: Date; last: Date } | null {
  if (typeof month !== "string") return null;
  const m = MONTH_RE.exec(month);
  if (!m) return null;
  const y = Number(m[1]), mo = Number(m[2]);
  return { first: new Date(Date.UTC(y, mo - 1, 1)), last: new Date(Date.UTC(y, mo, 0)) };
}

const day = (d: Date) => d.toISOString().slice(0, 10);
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export type UndoState = "none" | "full" | "partial";
export type CellStatus = "pending" | "approved" | "agreed" | "rejected" | "superseded";
export type ImportFate = "open" | "not-current" | "all-decided" | "replaced" | "nothing-to-decide" | "closed";

export type TimelineCell = {
  staffId: string;
  date: string;
  class: string;
  /** YoSched's value when the import was shown (a shift type id), null = blank. */
  yosched: string | null;
  proposal: unknown;
  status: CellStatus | string;
  decidedAt: string | null;
  /** The deciding run's name; null when none (pending, superseded, or undone). */
  decidedBy: string | null;
  /** The cell names a deciding run the history no longer keeps (pruned). */
  deciderGone: boolean;
};

export type TimelineEvent =
  | {
    kind: "import"; id: string; at: string; by: string; fileName: string; range: { start: string; end: string };
    /** In this month: the differences found, per class and per outcome; agreed = recorded as agreed by the Show,
     *  null when that is unavailable (card #1038: the Show's run is gone and it may have agreed some). */
    differences: number; byClass: Record<string, number>; byStatus: Record<string, number>; agreed: number | null;
    /** For the whole import (not only this month). */
    notImported: number; keptYosched: number;
    fate: ImportFate; fateAt: string | null;
    cells: TimelineCell[];
  }
  | {
    kind: "decide"; id: string; at: string; by: string; undo: UndoState; undoneAt: string | null;
    /** In this month, from the cells this run decided; null when the run was undone (see wholeImport). */
    counts: { approved: number; agreed: number; rejected: number } | null;
    /** An undone run: its counts for the whole import as recorded when it ran (the history's counts). */
    wholeImport: Record<string, number> | null;
  }
  | {
    kind: "apply"; id: string; at: string; by: string; fileName: string; undo: UndoState; undoneAt: string | null;
    /** Cells it changed in this month. */
    changed: number;
  }
  | {
    kind: "export"; id: string; at: string; fileName: string; layout: string; range: { start: string; end: string };
    /** Cells it recorded in this month. */
    cells: number;
    saved: "by-hand" | "automatically" | null; savedAt: string | null;
    /** Its automatic marking as saved was undone. */
    stampUndone: boolean;
  }
  | {
    kind: "saved"; id: string; at: string; by: string; fileName: string; undo: UndoState; undoneAt: string | null;
    agreed: number; skipped: number;
    /** By importing the stamped file (true), by hand (false); null when no export names this run any more (undone). */
    automatic: boolean | null;
  };

export type Timeline = {
  fileName: string;
  month: string;
  events: TimelineEvent[];
  /** Which limits cut the answer short. */
  truncated: { imports: boolean; runs: boolean; exports: boolean; cells: boolean };
};

type Tx = Pick<Prisma.TransactionClient,
  "mergeFile" | "mergeImport" | "mergePendingCell" | "mergeRun" | "mergeRunCell" | "mergeRunBaseline" | "mergeExport" | "mergeExportCell">;

const num = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0);
const undoOf = (s: string): UndoState => (s === "full" || s === "partial" ? s : "none");
/** Card #1038: how much older than an import the oldest surviving run must be to prove the import's run was never pruned. */
const NEVER_PRUNED_MARGIN_MS = 86_400_000;

const stageKeyOf = (applyKey: string | null) => (applyKey?.startsWith("stage:") ? applyKey.slice("stage:".length) : null);

/** null: the file is not known. */
export async function loadTimeline(tx: Tx, fileId: string, month: string): Promise<Timeline | null> {
  const b = monthBounds(month);
  if (!b) throw new Error("internal: month");
  const file = await tx.mergeFile.findUnique({ where: { id: fileId }, select: { name: true, importGeneration: true } });
  if (!file) return null;
  const overlaps = { rangeStart: { lte: b.last }, rangeEnd: { gte: b.first } };
  const inMonth = { gte: b.first, lte: b.last };

  const [importsRaw, runsRaw, exportsRaw] = await Promise.all([
    tx.mergeImport.findMany({
      where: { fileId, ...overlaps }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: TIMELINE_IMPORTS_MAX + 1,
      select: { id: true, createdAt: true, userName: true, fileName: true, rangeStart: true, rangeEnd: true, stageKey: true, generation: true, closedAt: true, closedByRunId: true, notImported: true, keptYosched: true, agreedAtShow: true },
    }),
    tx.mergeRun.findMany({
      where: { fileId, ...overlaps }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: TIMELINE_RUNS_MAX + 1,
      select: { id: true, createdAt: true, userName: true, fileName: true, direction: true, counts: true, undoState: true, undoneAt: true, applyKey: true },
    }),
    tx.mergeExport.findMany({
      where: { fileId, ...overlaps }, orderBy: [{ exportedAt: "desc" }, { id: "desc" }], take: TIMELINE_EXPORTS_MAX + 1,
      select: { id: true, exportedAt: true, fileName: true, layout: true, rangeStart: true, rangeEnd: true, confirmedAt: true, confirmedRunId: true, confirmMode: true },
    }),
  ]);
  const truncated = {
    imports: importsRaw.length > TIMELINE_IMPORTS_MAX, runs: runsRaw.length > TIMELINE_RUNS_MAX,
    exports: exportsRaw.length > TIMELINE_EXPORTS_MAX, cells: false,
  };
  const imports = importsRaw.slice(0, TIMELINE_IMPORTS_MAX);
  const runs = runsRaw.slice(0, TIMELINE_RUNS_MAX);
  const exports = exportsRaw.slice(0, TIMELINE_EXPORTS_MAX);
  const importIds = imports.map((i) => i.id);
  const runIds = runs.map((r) => r.id);
  const exportIds = exports.map((e) => e.id);

  // Totals are counted in SQL; the listed cells are capped in SQL (oldest import first).
  const [byClassStatus, superseded, anyCells, cellRows, runCellCounts, runBaselineCounts, exportCellCounts] = await Promise.all([
    importIds.length ? tx.mergePendingCell.groupBy({ by: ["importId", "class", "status"], where: { importId: { in: importIds }, date: inMonth }, _count: { _all: true } }) : [],
    // Whole import (any month): did a newer import replace it?
    importIds.length ? tx.mergePendingCell.groupBy({ by: ["importId"], where: { importId: { in: importIds }, status: "superseded" }, _count: { _all: true } }) : [],
    importIds.length ? tx.mergePendingCell.groupBy({ by: ["importId"], where: { importId: { in: importIds } }, _count: { _all: true } }) : [],
    importIds.length
      ? tx.mergePendingCell.findMany({
        where: { importId: { in: importIds }, date: inMonth },
        orderBy: [{ import: { createdAt: "asc" } }, { importId: "asc" }, { date: "asc" }, { staffId: "asc" }],
        take: TIMELINE_CELLS_MAX + 1,
        select: { importId: true, staffId: true, date: true, class: true, proposal: true, yoschedAtStage: true, status: true, decisionRunId: true, decidedAt: true },
      })
      : [],
    runIds.length ? tx.mergeRunCell.groupBy({ by: ["runId"], where: { runId: { in: runIds }, date: inMonth }, _count: { _all: true } }) : [],
    runIds.length ? tx.mergeRunBaseline.groupBy({ by: ["runId"], where: { runId: { in: runIds }, date: inMonth }, _count: { _all: true } }) : [],
    exportIds.length ? tx.mergeExportCell.groupBy({ by: ["exportId"], where: { exportId: { in: exportIds }, date: inMonth }, _count: { _all: true } }) : [],
  ]);
  truncated.cells = cellRows.length > TIMELINE_CELLS_MAX;
  const cellsListed = cellRows.slice(0, TIMELINE_CELLS_MAX);

  // In-month outcome counts per listed deciding run, from every cell that names it, whether or not its import
  // is listed (card #1036: a decision on the 101st import counted nothing).
  const decideIds = runs.filter((r) => r.direction === "decide").map((r) => r.id);
  const decidedBy: { decisionRunId: string | null; status: string; _count: { _all: number } }[] = [];
  for (const part of chunks(decideIds)) {
    decidedBy.push(...await tx.mergePendingCell.groupBy({ by: ["decisionRunId", "status"], where: { decisionRunId: { in: part }, date: inMonth }, _count: { _all: true } }));
  }
  // Who decided: resolved for every run a cell names, apart from the 200 runs listed (review #7447 W3).
  const named = [...new Set(cellsListed.flatMap((c) => (c.decisionRunId ? [c.decisionRunId] : [])))];
  const runName = new Map<string, string>(runs.map((r) => [r.id, r.userName]));
  const missing = named.filter((id) => !runName.has(id));
  for (const part of chunks(missing)) {
    for (const r of await tx.mergeRun.findMany({ where: { id: { in: part } }, select: { id: true, userName: true } })) runName.set(r.id, r.userName);
  }

  // Card #1036: a Show's own run and its import are linked by the stage key, each resolved even when the other is
  // past its list's limit. A listed Show run whose import is not listed stays part of that (unlisted) import.
  const stageImport = new Set(imports.map((i) => i.stageKey));
  const unmatchedKeys = [...new Set(runs.flatMap((r) => { const k = stageKeyOf(r.applyKey); return k !== null && r.direction === "into-yosched" && !stageImport.has(k) ? [k] : []; }))];
  for (const part of chunks(unmatchedKeys)) {
    for (const i of await tx.mergeImport.findMany({ where: { fileId, stageKey: { in: part } }, select: { stageKey: true } })) stageImport.add(i.stageKey);
  }
  const stageRunOf = new Map<string, string>();
  for (const r of runs) { const k = stageKeyOf(r.applyKey); if (k !== null && r.direction === "into-yosched") stageRunOf.set(k, r.id); }
  const unlistedStage = imports.filter((i) => !stageRunOf.has(i.stageKey)).map((i) => `stage:${i.stageKey}`);
  const extraRunIds: string[] = [];
  for (const part of chunks(unlistedStage)) {
    for (const r of await tx.mergeRun.findMany({ where: { fileId, direction: "into-yosched", applyKey: { in: part } }, select: { id: true, applyKey: true } })) {
      stageRunOf.set(stageKeyOf(r.applyKey)!, r.id);
      extraRunIds.push(r.id);
    }
  }
  const baselineCounts = [...runBaselineCounts];
  for (const part of chunks(extraRunIds)) {
    baselineCounts.push(...await tx.mergeRunBaseline.groupBy({ by: ["runId"], where: { runId: { in: part }, date: inMonth }, _count: { _all: true } }));
  }

  // Card #1036: how a listed marking as saved was saved, from the export that names it, listed or not.
  const savedBy = new Map(exports.filter((e) => e.confirmedRunId).map((e) => [e.confirmedRunId!, e.confirmMode]));
  const unnamed = runs.filter((r) => r.direction === "confirm-export" && !savedBy.has(r.id)).map((r) => r.id);
  for (const part of chunks(unnamed)) {
    for (const e of await tx.mergeExport.findMany({ where: { fileId, confirmedRunId: { in: part } }, select: { confirmedRunId: true, confirmMode: true } })) savedBy.set(e.confirmedRunId!, e.confirmMode);
  }

  // Card #1038: an import whose Show's run is gone. Its marker says how many values the Show agreed (0: it wrote no
  // run). An import from before the marker (null) agreed on nothing only if its run can never have been pruned:
  // pruning deletes runs older than a cutoff, so a surviving run R means every cutoff so far was <= R.createdAt, and
  // a Show's run is created after its import in the same transaction. The day's margin only adds "unavailable".
  let oldestRun: Date | null | undefined;
  if (imports.some((i) => !stageRunOf.has(i.stageKey) && i.agreedAtShow === null)) {
    oldestRun = (await tx.mergeRun.aggregate({ _min: { createdAt: true } }))._min.createdAt;
  }
  const agreedWithoutRun = (i: { createdAt: Date; agreedAtShow: number | null }): number | null => {
    if (i.agreedAtShow !== null) return i.agreedAtShow === 0 ? 0 : null;
    return oldestRun && i.createdAt.getTime() >= oldestRun.getTime() + NEVER_PRUNED_MARGIN_MS ? 0 : null;
  };

  const events: TimelineEvent[] = [];
  const baselinesOf = new Map(baselineCounts.map((g) => [g.runId, g._count._all]));
  const supersededOf = new Map(superseded.map((g) => [g.importId, g._count._all]));
  const cellsOf = new Map(anyCells.map((g) => [g.importId, g._count._all]));

  for (const i of imports) {
    const byClass: Record<string, number> = {}, byStatus: Record<string, number> = {};
    let differences = 0;
    for (const g of byClassStatus) {
      if (g.importId !== i.id) continue;
      byClass[g.class] = (byClass[g.class] ?? 0) + g._count._all;
      byStatus[g.status] = (byStatus[g.status] ?? 0) + g._count._all;
      differences += g._count._all;
    }
    let fate: ImportFate;
    if (i.closedAt === null) fate = i.generation === file.importGeneration ? "open" : "not-current";
    else if (i.closedByRunId !== null) fate = "all-decided";
    else if ((supersededOf.get(i.id) ?? 0) > 0) fate = "replaced";
    else if ((cellsOf.get(i.id) ?? 0) === 0) fate = "nothing-to-decide";
    else fate = "closed";
    const stageRun = stageRunOf.get(i.stageKey);
    events.push({
      kind: "import", id: i.id, at: i.createdAt.toISOString(), by: i.userName, fileName: i.fileName,
      range: { start: day(i.rangeStart), end: day(i.rangeEnd) },
      differences, byClass, byStatus, agreed: stageRun ? (baselinesOf.get(stageRun) ?? 0) : agreedWithoutRun(i),
      notImported: i.notImported, keptYosched: i.keptYosched,
      fate, fateAt: fate === "open" || fate === "not-current" ? null : iso(i.closedAt),
      cells: cellsListed.filter((c) => c.importId === i.id).map((c) => ({
        staffId: c.staffId, date: day(c.date), class: c.class, yosched: c.yoschedAtStage, proposal: c.proposal, status: c.status,
        decidedAt: c.decisionRunId ? iso(c.decidedAt) : (c.status === "superseded" ? iso(c.decidedAt) : null),
        decidedBy: c.decisionRunId ? (runName.get(c.decisionRunId) ?? null) : null,
        deciderGone: !!c.decisionRunId && !runName.has(c.decisionRunId),
      })),
    });
  }

  for (const r of runs) {
    const base = { id: r.id, at: r.createdAt.toISOString(), by: r.userName, undo: undoOf(r.undoState), undoneAt: iso(r.undoneAt) };
    const counts = (r.counts ?? {}) as Record<string, unknown>;
    if (r.direction === "decide") {
      let counted: { approved: number; agreed: number; rejected: number } | null = null;
      if (base.undo === "none") {
        counted = { approved: 0, agreed: 0, rejected: 0 };
        for (const g of decidedBy) {
          if (g.decisionRunId !== r.id) continue;
          if (g.status === "approved" || g.status === "agreed" || g.status === "rejected") counted[g.status] += g._count._all;
        }
      }
      // As the run recorded them (the history's own counts): placed/removed are the cells it changed,
      // agreed every value it recorded as agreed (approvals included), rejected the cells it rejected.
      const whole = base.undo === "none" ? null : {
        placed: num(counts.placed), removed: num(counts.removed), agreed: num(counts.agreed), skipped: num(counts.skipped), rejected: num(counts.rejected),
      };
      events.push({ kind: "decide", ...base, counts: counted, wholeImport: whole });
    } else if (r.direction === "into-yosched") {
      const k = stageKeyOf(r.applyKey);
      if (k !== null && stageImport.has(k)) continue; // a Show's own run: part of its import event
      events.push({ kind: "apply", ...base, fileName: r.fileName, changed: runCellCounts.find((g) => g.runId === r.id)?._count._all ?? 0 });
    } else if (r.direction === "confirm-export") {
      const mode = savedBy.get(r.id);
      events.push({ kind: "saved", ...base, fileName: r.fileName, agreed: num(counts.agreed), skipped: num(counts.skipped), automatic: mode === undefined ? null : mode === "stamp" });
    }
  }

  for (const e of exports) {
    events.push({
      kind: "export", id: e.id, at: e.exportedAt.toISOString(), fileName: e.fileName, layout: e.layout,
      range: { start: day(e.rangeStart), end: day(e.rangeEnd) },
      cells: exportCellCounts.find((g) => g.exportId === e.id)?._count._all ?? 0,
      saved: e.confirmedAt ? (e.confirmMode === "stamp" ? "automatically" : "by-hand") : null,
      savedAt: iso(e.confirmedAt), stampUndone: e.confirmMode === "stamp-undone",
    });
  }

  // Oldest first; at the same moment, the order above (import, runs, exports) stands.
  const order = new Map(events.map((e, n) => [e, n]));
  events.sort((a, c) => (a.at < c.at ? -1 : a.at > c.at ? 1 : order.get(a)! - order.get(c)!));
  return { fileName: file.name, month, events, truncated };
}

/** The files the timeline can show, by name. */
export async function timelineFiles(tx: Pick<Prisma.TransactionClient, "mergeFile">): Promise<{ id: string; name: string }[]> {
  return tx.mergeFile.findMany({ orderBy: { name: "asc" }, select: { id: true, name: true }, take: 500 });
}
