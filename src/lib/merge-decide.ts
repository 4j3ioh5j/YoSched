/**
 * Card #648 slice 3: approve or reject file changes stored on the schedule (the grid's FM marks),
 * like requests. Never trusts the page. Under the merge lock order, (a) every day of every month
 * the checks read (lockDayCaps), (b) the merge_files rows of this file AND of every file with a
 * competing pending change on the same person-days, in id order, (c) their merge_imports rows in id
 * order:
 *   - the import must be open AND current (its generation is the file's), else "replaced";
 *   - each cell must still be pending at the revision the page showed, else 409 with its id;
 *   - each live cell must carry the version the page showed, else 409 with the live value and version;
 *   - each proposal is classed again against the live cell: YoSched already has it → closed as
 *     agreed, the agreed value moves forward, nothing is written ("already matches");
 *   - an approve whose kind of difference (classed now, against the live cell and the agreed value,
 *     whatever the upload saw) Settings › File merge does not set to Take the file's (card #1019;
 *     asksFor) needs that cell's explicit choice (conflictAck), bound by the version check to the
 *     value the page showed, else 409 with the cell ids (review #3841);
 *   - an approve where another file proposes something else needs the panel's choice, bound to
 *     exactly the competing cells it showed (import, cell, proposal, revision), else 409 with the
 *     current set. The other file's cell is never touched (review #3813).
 * Then the rule checks on the whole proposed schedule (blocking refuses, unseen → 409, as Apply)
 * and the ONE shared commit (commitMerge): backups, writes, the run for Undo, agreed values,
 * rejections remembered (reject writes no cell). Each decided cell flips by compare-and-set on
 * status and revision, with a new revision; the import closes, carrying the run, when nothing in it
 * is pending. The page's apply key makes a retry return the same run.
 */
import { randomUUID } from "node:crypto";
import { prisma } from "./prisma";
import { getPayPeriods } from "./pay-periods-server";
import { checkRows, liveSpan, loadMergeData, type LiveRow } from "./merge-review-run";
import { DAY_CAP_TX, lockDayCaps } from "./day-cap-db";
import { commitMerge, monthDays, MergeRefused, type ApplyFail, type MergeWrite } from "./merge-apply";
import { lockMergeFiles, type RejectItem } from "./merge-rejections";
import type { Proposal } from "./merge-proposal";
import type { DiffClass, DiffRow, FileValue } from "./merge-file-diff";
import type { ReviewPick } from "./merge-review";
import { asksFor, asksKey, type MergeSettings } from "./merge-settings";
import { DECIDE_MAX } from "./file-change-decide";
import { keyBox, onlyKeys } from "./merge-keyed";

export type DecideAction = "approve" | "reject" | { option: number };
export type Decision = { cellId: string; revision: string; action: DecideAction; version: string | null };
export type Competitor = { importId: string; cellId: string; proposalKey: string; revision: string };
export type DecideArgs = {
  importId: string;
  decisions: Decision[];
  competitors?: Competitor[];
  choiceAck?: boolean;
  /** Cells where the user chose the file's value over a YoSched value changed since they last agreed. */
  conflictAck?: readonly string[];
  seenWarnings: readonly string[];
  applyKey: string;
  user: { id: string; name: string };
  settings: MergeSettings;
};
export type DecideOk = {
  ok: true; replay: boolean; runId: string; cells: { staffId: string; date: string }[];
  approved?: number; rejected?: number; alreadyMatched?: number; closed?: boolean;
};
export type DecideFail = ApplyFail & {
  decided?: string[];
  staleCells?: { cellId: string; now: string | null; version: string | null }[];
  competitors?: Competitor[];
  needChoice?: string[];
};

export { DECIDE_MAX };
export const REPLACED = "This import was replaced by a newer one. Showing the newer changes.";

const day = (d: Date) => d.toISOString().slice(0, 10);
const keyOf = (staffId: string, date: string) => `${staffId}|${date}`;

/** Card #1019: why approving needs a choice, by the kinds that asked (the #1015 and conflict texts kept). */
export function needChoiceText(asked: ReadonlySet<DiffClass>): string {
  if (asked.has("yosched-only")) return "YoSched changed some of these since they last agreed with the file. Choose which value to keep.";
  if (asked.has("conflict")) return "YoSched and the file both changed here since they last agreed. Choose which value to keep.";
  return "Settings › File import ask before taking the file's value here (first import of the file, or changed only in the file). Choose which value to keep.";
}

class Refused extends Error { constructor(public readonly fail: DecideFail) { super(fail.error); } }

const replayOf = async (client: Pick<typeof prisma, "mergeRun">, applyKey: string): Promise<DecideOk | null> => {
  const r = await client.mergeRun.findUnique({ where: { applyKey }, select: { id: true, fileId: true, cells: { select: { staffId: true, date: true } } } });
  return r ? { ok: true, replay: true, runId: r.id, cells: r.cells.map((c) => ({ staffId: c.staffId, date: day(c.date) })) } : null;
};

/** A stored proposal as the file values a diff row carries. */
function fileValues(p: Proposal): { file: FileValue | null; options?: FileValue[] } {
  const v = (id: string | null): FileValue => (id === null ? { kind: "none" } : { kind: "shift", shiftTypeId: id });
  if (p.kind === "shift") return { file: v(p.id) };
  if (p.kind === "none") return { file: v(null) };
  return { file: null, options: p.values.map(v) };
}
const sameSet = (a: readonly Competitor[], b: readonly Competitor[]) => {
  const s = (x: Competitor) => `${x.importId}|${x.cellId}|${x.proposalKey}|${x.revision}`;
  const A = new Set(a.map(s));
  return A.size === b.length && b.every((x) => A.has(s(x)));
};

export async function decidePending(a: DecideArgs): Promise<DecideOk | DecideFail> {
  if (a.decisions.length === 0) return { ok: false, status: 400, error: "Choose which file changes to approve or reject." };
  if (a.decisions.length > DECIDE_MAX) return { ok: false, status: 400, error: `Decide at most ${DECIDE_MAX} file changes at once.` };
  if (new Set(a.decisions.map((d) => d.cellId)).size !== a.decisions.length) return { ok: false, status: 400, error: "A file change was listed twice." };
  const earlier = await replayOf(prisma, a.applyKey);
  if (earlier) return earlier;
  const head = await prisma.mergeImport.findUnique({ where: { id: a.importId }, select: { id: true, fileId: true } });
  if (!head) return { ok: false, status: 404, error: "Those file changes are gone (the file was forgotten, or its history pruned)." };
  const ids = a.decisions.map((d) => d.cellId);
  const where0 = await prisma.mergePendingCell.findMany({ where: { id: { in: ids }, importId: a.importId }, select: { staffId: true, date: true } });
  const dates = where0.map((c) => day(c.date)).sort();
  // getPayPeriods may regenerate rows in a transaction of its own: never inside ours.
  const payPeriods = dates.length ? await getPayPeriods() : [];
  const range = dates.length ? { start: dates[0], end: dates[dates.length - 1] } : null;
  const lock = range ? monthDays(liveSpan(range, payPeriods).start, liveSpan(range, payPeriods).end) : { dates: [] as string[] };
  // The files with a competing pending change there, to lock in (b); checked again under the locks.
  // Card #1034: the box (staff × date span) and then the exact cells, not one OR branch per cell; both calls use
  // this, so the recheck under the locks compares like with like.
  const rivalsOf = async (client: Pick<typeof prisma, "mergePendingCell">, cells: readonly { staffId: string; date: Date }[]) =>
    cells.length === 0 ? [] : onlyKeys(await client.mergePendingCell.findMany({
      where: { status: "pending", importId: { not: a.importId }, import: { closedAt: null }, ...keyBox(cells)! },
      select: { id: true, importId: true, staffId: true, date: true, proposalKey: true, revision: true, import: { select: { fileId: true, generation: true, closedAt: true, file: { select: { importGeneration: true, name: true } } } } },
    }), cells);
  const rivalFiles0 = new Set((await rivalsOf(prisma, where0)).map((r) => r.import.fileId));

  try {
    return await prisma.$transaction(async (tx) => {
      if (lock.dates.length) await lockDayCaps(tx, lock.dates); // (a) before any read
      await lockMergeFiles(tx, [head.fileId, ...rivalFiles0]); // (b)
      const imp0 = await tx.mergeImport.findUnique({ where: { id: a.importId }, select: { id: true } });
      if (!imp0) throw new Refused({ ok: false, status: 404, error: "Those file changes are gone (the file was forgotten, or its history pruned)." });
      const cellsNow = await tx.mergePendingCell.findMany({ where: { id: { in: ids }, importId: a.importId } });
      const rivalsAll = (await rivalsOf(tx, cellsNow)).filter((r) => r.import.closedAt === null && r.import.generation === r.import.file.importGeneration);
      // A file that began competing after the first read was not locked in (b): ask again.
      if (rivalsAll.some((r) => !rivalFiles0.has(r.import.fileId))) throw new Refused({ ok: false, status: 409, error: "Another file's changes arrived meanwhile. Try again." });
      for (const id of [...new Set([a.importId, ...rivalsAll.map((r) => r.importId)])].sort()) {
        await tx.$queryRaw`SELECT id FROM "merge_imports" WHERE id = ${id} FOR UPDATE`; // (c)
      }
      const again = await replayOf(tx, a.applyKey);
      if (again) return again;

      const imp = await tx.mergeImport.findUnique({
        where: { id: a.importId },
        select: { id: true, fileId: true, fileName: true, fileHash: true, generation: true, closedAt: true, rangeStart: true, rangeEnd: true, file: { select: { name: true, importGeneration: true } } },
      });
      if (!imp) throw new Refused({ ok: false, status: 404, error: "Those file changes are gone (the file was forgotten, or its history pruned)." });
      if (imp.closedAt !== null || imp.generation !== imp.file.importGeneration) throw new Refused({ ok: false, status: 409, error: REPLACED });

      const byId = new Map(cellsNow.map((c) => [c.id, c] as const));
      const decided = a.decisions.filter((d) => { const c = byId.get(d.cellId); return !c || c.status !== "pending" || c.revision !== d.revision; }).map((d) => d.cellId);
      if (decided.length) throw new Refused({ ok: false, status: 409, error: "Some of these file changes were decided or replaced meanwhile. Showing them again.", decided });

      const cellDates = cellsNow.map((c) => day(c.date)).sort();
      const snap = await loadMergeData(tx, { range: { start: cellDates[0], end: cellDates[cellDates.length - 1] }, fileId: imp.fileId }, payPeriods);
      const live = new Map<string, LiveRow>((snap.cells ?? []).map((c) => [keyOf(c.staffId, day(c.date)), c]));
      const baseline = new Map((snap.baselines ?? []).map((b) => [keyOf(b.staffId, day(b.date)), b.value] as const));

      const staleCells: NonNullable<DecideFail["staleCells"]> = [];
      for (const d of a.decisions) {
        const c = byId.get(d.cellId)!;
        const now = live.get(keyOf(c.staffId, day(c.date)));
        const version = now ? now.updatedAt.toISOString() : null;
        // Approving what YoSched already has decides nothing the page could have seen wrong (two
        // uploads proposing the same value: the first one's approval writes it).
        const p = c.proposal as Proposal;
        if (d.action === "approve" && p.kind !== "options" && (p.kind === "shift" ? p.id : null) === (now?.shiftTypeId ?? null)) continue;
        if (version !== d.version) staleCells.push({ cellId: c.id, now: now?.shiftTypeId ?? null, version });
      }
      if (staleCells.length) throw new Refused({ ok: false, status: 409, error: "Someone changed the schedule since these file changes were shown. Showing them again.", staleCells });

      const rows: DiffRow[] = [];
      const picks = new Map<string, ReviewPick>();
      const writes: MergeWrite[] = [];
      const agreed: { staffId: string; date: string; value: string | null }[] = [];
      const rejects: RejectItem[] = [];
      const outcome = new Map<string, "approved" | "rejected" | "agreed">();
      let refusedCompetitors: Competitor[] | null = null;
      const conflictAck = new Set(a.conflictAck ?? []);
      const needChoice: string[] = [];
      const asks = asksFor(a.settings);
      const asked = new Set<DiffClass>();
      for (const d of a.decisions) {
        const c = byId.get(d.cellId)!;
        const date = day(c.date);
        const k = keyOf(c.staffId, date);
        const y = live.get(k)?.shiftTypeId ?? null;
        const p = c.proposal as Proposal;
        const fv = fileValues(p);
        const single = p.kind === "options" ? undefined : p.kind === "shift" ? p.id : null;
        if (d.action === "reject") {
          // "YoSched's value is right", unless it already is the file's: then both sides agree.
          if (single !== undefined && single === y) { agreed.push({ staffId: c.staffId, date, value: y }); outcome.set(c.id, "agreed"); continue; }
          rejects.push({ staffId: c.staffId, date, proposalKey: c.proposalKey, yoschedValue: y });
          outcome.set(c.id, "rejected");
          continue;
        }
        if (typeof d.action === "object" ? p.kind !== "options" : p.kind === "options") {
          throw new Refused({ ok: false, status: 400, error: p.kind === "options" ? "The file gives more than one value here: choose one of them." : "Only a file that disagrees with itself offers a choice of values." });
        }
        let value: string | null;
        if (typeof d.action === "object") {
          const opt = fv.options?.[d.action.option];
          if (!opt || !Number.isInteger(d.action.option)) throw new Refused({ ok: false, status: 400, error: "That value is not one the file gives." });
          value = opt.kind === "shift" ? opt.shiftTypeId : null;
        } else value = single as string | null;
        // Another current file proposing something else for this person and day.
        const rivals = rivalsAll.filter((r) => r.staffId === c.staffId && day(r.date) === date && r.proposalKey !== c.proposalKey)
          .map((r) => ({ importId: r.importId, cellId: r.id, proposalKey: r.proposalKey, revision: r.revision }));
        if (rivals.length && (!a.choiceAck || !sameSet(a.competitors ?? [], rivals))) { refusedCompetitors = [...(refusedCompetitors ?? []), ...rivals]; continue; }
        if (value === y) {
          // YoSched already has it: both sides agree (an option chosen from a file that disagrees
          // with itself moves nothing: the file still disagrees there).
          if (p.kind !== "options") agreed.push({ staffId: c.staffId, date, value });
          outcome.set(c.id, "agreed");
          continue;
        }
        const b = baseline.has(k) ? baseline.get(k)! : undefined;
        const cls: DiffClass = p.kind === "options" ? "in-file-conflict" : b === undefined ? "first-sync" : y === b ? "file-only" : value === b ? "yosched-only" : "conflict";
        // Card #1019 (and #1015): approving the file's value needs the cell's explicit choice unless
        // Settings › File merge sets this kind of difference, classed NOW, to Take the file's. The
        // settings are this request's own, so a setting changed after the Show counts (fail closed).
        const askKey = asksKey(cls);
        if (askKey !== null && asks[askKey] && !conflictAck.has(c.id)) { needChoice.push(c.id); asked.add(cls); continue; }
        rows.push({ staffId: c.staffId, date, class: cls, yosched: y, file: fv.file, fileOptions: fv.options, baseline: b, from: ["staff"], at: [] } as DiffRow);
        picks.set(k, typeof d.action === "object" ? d.action : "file");
        writes.push({ key: k, staffId: c.staffId, date, shiftTypeId: value });
        if (p.kind !== "options") agreed.push({ staffId: c.staffId, date, value });
        outcome.set(c.id, "approved");
      }
      if (refusedCompetitors) throw new Refused({ ok: false, status: 409, error: "Another file proposes something else here. Choose between the files.", competitors: refusedCompetitors });
      if (needChoice.length) throw new Refused({ ok: false, status: 409, error: needChoiceText(asked), needChoice });

      const warnings = rows.length ? checkRows(snap, rows, picks, live, a.settings) : new Map();
      const run = await commitMerge(tx, {
        file: { id: imp.fileId, name: imp.file.name }, newFileName: null, label: imp.file.name, user: a.user, fileName: imp.fileName, fileHash: imp.fileHash,
        range: { start: day(imp.rangeStart), end: day(imp.rangeEnd) }, direction: "decide", applyKey: a.applyKey, writes, live, warnings,
        seenWarnings: a.seenWarnings, agreed, baselines: snap.baselines ?? [], rejects, historyDays: a.settings.historyDays,
      });

      const at = new Date();
      for (const d of a.decisions) {
        const status = outcome.get(d.cellId)!;
        const { count } = await tx.mergePendingCell.updateMany({
          where: { id: d.cellId, status: "pending", revision: d.revision },
          data: { status, revision: randomUUID(), decisionRunId: run.runId, decidedAt: at, decidedBy: a.user.id },
        });
        if (count !== 1) throw new Refused({ ok: false, status: 409, error: "Some of these file changes were decided or replaced meanwhile. Showing them again.", decided: [d.cellId] });
      }
      const left = await tx.mergePendingCell.count({ where: { importId: a.importId, status: "pending" } });
      if (left === 0) await tx.mergeImport.update({ where: { id: a.importId }, data: { closedAt: at, closedByRunId: run.runId } });
      const n = (s: string) => [...outcome.values()].filter((x) => x === s).length;
      return {
        ok: true as const, replay: false, runId: run.runId, cells: writes.map((w) => ({ staffId: w.staffId, date: w.date })),
        approved: n("approved"), rejected: n("rejected"), alreadyMatched: n("agreed"), closed: left === 0,
      };
    }, DAY_CAP_TX);
  } catch (e) {
    if (e instanceof Refused) return e.fail;
    if (e instanceof MergeRefused) return e.fail;
    if ((e as { code?: string }).code === "P2002" && String((e as { meta?: { target?: unknown } }).meta?.target ?? "").includes("applyKey")) {
      const r = await replayOf(prisma, a.applyKey);
      if (r) return r;
    }
    throw e;
  }
}

