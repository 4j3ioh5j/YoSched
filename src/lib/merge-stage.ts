/**
 * Card #648 slice 1: "Show on the schedule". The differences of a named file are stored as one
 * import of pending cells (approved or rejected later on the schedule, like requests) and notes
 * (differences only shown). Nothing on the schedule changes here.
 *
 * Never trusts the page: the file is read, matched and compared again inside ONE transaction, after
 * the merge lock order: (a) every day of every affected month (lockDayCaps), (b) the file row,
 * (c) the file's open import. The previous open import of the file is closed and its pending cells
 * superseded; the file's import generation moves on, so a superseded import never becomes current
 * again. Differences rejected earlier with the same proposal are not staged (computeReview drops
 * them); a cell the file leaves blank proposes nothing and is staged as a note. The page's stage key
 * makes a retry after a lost reply return the same import.
 *
 * Card #993 P5-1: the cells where the file and YoSched already agree become the file's agreed values
 * (Apply recorded them; Apply retires in P5-3): one zero-write merge run in the same transaction,
 * undoable from the history, only when an agreed value would change or a rejection there is cleared.
 */
import { createHash, randomUUID } from "node:crypto";
import { prisma } from "./prisma";
import { getPayPeriods } from "./pay-periods-server";
import { readScheduleFile } from "./merge-file-read";
import { asksKey, defaultPick, readLimitsFrom } from "./merge-settings";
import type { DiffClass } from "./merge-file-diff";
import { computeReview, NOTHING_COMPARED, loadMergeData, liveSpan, type ReviewArgs } from "./merge-review-run";
import { DAY_CAP_TX, lockDayCaps } from "./day-cap-db";
import { commitMerge, monthDays, MergeRefused, type ApplyFail } from "./merge-apply";
import { lockMergeFiles } from "./merge-rejections";
import { proposalKey, proposalOf } from "./merge-proposal";
import { agreementAtShow } from "./merge-show-agree";
import { rememberFileColumns } from "./merge-file-columns";
import { settleStamp } from "./merge-stamp";

export type StageArgs = ReviewArgs & {
  importKey: string | null;
  stageKey: string;
  newFileName: string | null;
  user: { id: string; name: string };
};
/** Card #993 P3a: `first`, the earliest change still waiting (date, then person id): the grid goes there. */
export type FirstPending = { date: string; staffId: string };
export type StageOk = { ok: true; replay: boolean; importId: string | null; fileId: string; pending: number; notes: number; rejectedEarlier: number; first: FirstPending | null;
  /** Card #993 P3c: cells of the file not read because their text is "Don't import". */
  notImported: number;
  /** Card #993 P5-1: cells recorded as the file's agreed values by this Show (0: none, or a server before P5-1 sends none). */
  agreed: number;
  /** Card #1015 / #1019: cells not staged because Settings › File merge sets their kind to Keep YoSched's. */
  keptYosched: number };

export const NAME_FIRST = "Changes shown on the schedule are remembered per file. Give this file a name first.";
const asDate = (s: string) => new Date(`${s}T00:00:00Z`);

/** Card #993 P5-1: the merge run a Show writes for its agreed values; its key is the stage key's. */
const runKeyOf = (stageKey: string) => `stage:${stageKey}`;

async function replayOf(client: Pick<typeof prisma, "mergeImport" | "mergePendingCell" | "mergeRun">, stageKey: string): Promise<StageOk | null> {
  const imp = await client.mergeImport.findUnique({ where: { stageKey }, select: { id: true, fileId: true, notImported: true, keptYosched: true, agreedAtShow: true, _count: { select: { cells: true, notes: true } } } });
  if (!imp) return null;
  const empty = imp._count.cells + imp._count.notes === 0;
  // A replay's first change: its earliest cell still waiting (cells decided or superseded since are not).
  const f = await client.mergePendingCell.findFirst({ where: { importId: imp.id, status: "pending" }, orderBy: [{ date: "asc" }, { staffId: "asc" }], select: { date: true, staffId: true } });
  const first = f ? { date: f.date.toISOString().slice(0, 10), staffId: f.staffId } : null;
  // The run commits with the import (one transaction), so a stored import without a run recorded nothing.
  const run = await client.mergeRun.findUnique({ where: { applyKey: runKeyOf(stageKey) }, select: { counts: true } });
  // Card #1038: a run pruned since falls back to the count the import stored.
  const agreed = run ? Number((run.counts as { agreed?: unknown } | null | undefined)?.agreed ?? 0) || 0 : (imp.agreedAtShow ?? 0);
  return { ok: true, replay: true, importId: empty ? null : imp.id, fileId: imp.fileId, pending: imp._count.cells, notes: imp._count.notes, rejectedEarlier: 0, first, notImported: imp.notImported, agreed, keptYosched: imp.keptYosched ?? 0 };
}

/** The earliest of the cells just staged (date, then person id), as a replay reads it. */
function firstOf(cells: readonly { staffId: string; date: Date }[]): FirstPending | null {
  let best: { staffId: string; date: string } | null = null;
  for (const c of cells) {
    const d = c.date.toISOString().slice(0, 10);
    if (!best || d < best.date || (d === best.date && c.staffId < best.staffId)) best = { date: d, staffId: c.staffId };
  }
  return best;
}

export async function stageMerge(a: StageArgs): Promise<StageOk | ApplyFail> {
  if (!a.fileId && !a.newFileName) return { ok: false, status: 400, error: NAME_FIRST };
  const read = await readScheduleFile(a.fileName, a.bytes, readLimitsFrom(a.settings));
  if (!read.ok) return { ok: false, status: 400, error: read.error };
  const fileHash = createHash("sha256").update(a.bytes).digest("hex");
  const earlier = await replayOf(prisma, a.stageKey);
  if (earlier) return earlier;
  // Card #1030 S3: a stamped file's own export is marked as saved before the snapshot below.
  await settleStamp(read, a.fileId, a.user);
  // getPayPeriods may regenerate rows in a transaction of its own: never inside ours.
  const payPeriods = await getPayPeriods();
  const lock = monthDays(liveSpan(a.range, payPeriods).start, liveSpan(a.range, payPeriods).end);

  try {
    return await prisma.$transaction(async (tx) => {
      await lockDayCaps(tx, lock.dates); // (a) before any read
      if (a.fileId) await lockMergeFiles(tx, [a.fileId]); // (b)
      const again = await replayOf(tx, a.stageKey);
      if (again) return again;

      const snap = await loadMergeData(tx, a, payPeriods, { exportDays: a.settings.fileDays });
      if (a.fileId && !snap.file) throw new MergeRefused({ ok: false, status: 409, error: "That file was forgotten in Settings. Choose the file again." });
      const c = computeReview(a, read.sheets, fileHash, snap, { defaults: false });
      if (!c.ok) throw new MergeRefused(c);
      if (c.match.datesSeen.length === 0) throw new MergeRefused({ ok: false, status: 400, error: NOTHING_COMPARED });
      if (a.importKey !== c.importKey) throw new MergeRefused({ ok: false, status: 409, error: "What the import reads from the file changed after the review (the columns it imports, a remembered name or code, or a saved layout). Review again." });

      let fileId = snap.file?.id ?? null;
      if (!fileId) {
        try {
          // A new row: this transaction holds it until commit, so (b) holds for it too.
          fileId = (await tx.mergeFile.create({ data: { name: a.newFileName! }, select: { id: true } })).id;
        } catch (e) {
          if ((e as { code?: string }).code === "P2002") throw new MergeRefused({ ok: false, status: 409, error: `A file named "${a.newFileName}" already exists. Choose it under Change.` });
          throw e;
        }
      }

      // (c) the file's open import: closed, and its undecided cells superseded.
      const open = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "merge_imports" WHERE "fileId" = ${fileId} AND "closedAt" IS NULL ORDER BY id FOR UPDATE`;
      for (const o of open) {
        await tx.mergePendingCell.updateMany({ where: { importId: o.id, status: "pending" }, data: { status: "superseded", revision: randomUUID(), decidedAt: new Date(), decidedBy: a.user.id } });
        await tx.mergeImport.update({ where: { id: o.id }, data: { closedAt: new Date() } });
      }

      // Card #1021: a Settings editor's Show remembers this upload's column answers and date column
      // for the file (under the file lock above; rolled back with the Show if it fails).
      if (a.mayRemember === true) await rememberFileColumns(tx, fileId, c.remember);

      const rejectedEarlier = Number(c.review.rejectedEarlier ?? 0);
      // Card #1015 / #1019: a difference whose kind Settings › File merge sets to Keep YoSched's
      // (changed only in YoSched, only in the file, on both sides, or a first merge) is kept as
      // YoSched has it: not staged, counted; no agreed value moves and nothing is remembered as
      // rejected (the next Show keeps it again while the setting says so). A file that disagrees
      // with itself always asks; a blank in the file is a note.
      const kept = (cls: DiffClass) => asksKey(cls) !== null && defaultPick(a.settings, cls) === "yosched";
      let keptYosched = 0;
      const cells = c.rows.flatMap((r) => {
        const p = proposalOf(r);
        if (!p) return [];
        if (kept(r.class)) { keptYosched++; return []; }
        const now = c.live.get(`${r.staffId}|${r.date}`);
        return [{
          staffId: r.staffId, date: asDate(r.date), class: r.class, proposal: p, proposalKey: proposalKey(p),
          baselineKnown: r.baseline !== undefined, baseline: r.baseline ?? null, yoschedAtStage: r.yosched,
          yoschedVersion: now ? now.updatedAt.toISOString() : null, dedIds: r.dedIds ?? [], revision: randomUUID(),
        }];
      });
      const notes = [
        ...c.rows.filter((r) => r.class === "file-blank").map((r) => ({ kind: "blank", columnId: null, staffId: r.staffId, date: asDate(r.date), detail: { yosched: r.yosched } })),
        ...c.shown.listDiffs.map((x) => ({ kind: "list", columnId: x.aggId, staffId: null, date: asDate(x.date), detail: { onlyInFile: x.onlyInFile, onlyInYoSched: x.onlyInYoSched, unknown: x.unknown, text: x.text } })),
        ...c.shown.dedShown.map((x) => ({ kind: "ded", columnId: x.shiftTypeId, staffId: null, date: asDate(x.date), detail: { onlyInFile: x.onlyInFile, onlyInYoSched: x.onlyInYoSched, unknown: x.unknown, text: x.text } })),
        ...c.shown.staffShown.map((x) => ({ kind: "staff", columnId: null, staffId: x.staffId, date: asDate(x.date), detail: { file: x.file, yosched: x.yosched } })),
      ];
      // Closed imports go with merge history.
      await tx.mergeImport.deleteMany({ where: { closedAt: { lt: new Date(Date.now() - a.settings.historyDays * 86_400_000) } } });
      // Every upload moves the generation on and keeps its stage key, an empty one too (review
      // #3822): a retry of it must not supersede a newer upload, and no older import may become
      // current again. An empty upload is stored already closed.
      const empty = cells.length === 0 && notes.length === 0;
      const agreed = agreementAtShow(c.equal, snap.baselines ?? [], snap.rejections ?? []);
      const { importGeneration } = await tx.mergeFile.update({ where: { id: fileId }, data: { importGeneration: { increment: 1 }, updatedAt: new Date() }, select: { importGeneration: true } });
      const imp = await tx.mergeImport.create({
        data: {
          fileId, fileName: a.fileName.slice(0, 200), fileHash, importKey: c.importKey, rangeStart: asDate(a.range.start), rangeEnd: asDate(a.range.end),
          userId: a.user.id, userName: a.user.name, generation: importGeneration, stageKey: a.stageKey,
          closedAt: empty ? new Date() : null,
          notImported: c.match.notImported,
          keptYosched,
          // Card #1038: > 0 exactly when the run below is written, in this transaction.
          agreedAtShow: agreed.length,
        },
        select: { id: true },
      });
      if (cells.length) await tx.mergePendingCell.createMany({ data: cells.map((x) => ({ ...x, importId: imp.id })) });
      if (notes.length) await tx.mergePendingNote.createMany({ data: notes.map((x) => ({ ...x, importId: imp.id })) });

      // Card #993 P5-1: where both sides already agree, the agreed value moves there, as Apply did
      // (equal cells are never differences, so no pending cell is touched). The baselines and
      // rejections were read under the locks above (`agreed`, before the import); the run is the before-image Undo uses.
      if (agreed.length) {
        const name = snap.file?.name ?? a.newFileName!;
        await commitMerge(tx, {
          file: { id: fileId, name }, newFileName: null, label: name, user: a.user, fileName: a.fileName, fileHash,
          range: a.range, direction: "into-yosched", applyKey: runKeyOf(a.stageKey), writes: [], live: c.live, warnings: new Map(), seenWarnings: [],
          agreed, baselines: snap.baselines ?? [], rejects: [], historyDays: a.settings.historyDays,
        });
      }
      return { ok: true as const, replay: false, importId: empty ? null : imp.id, fileId, pending: cells.length, notes: notes.length, rejectedEarlier, first: firstOf(cells), notImported: c.match.notImported, agreed: agreed.length, keptYosched };
    }, DAY_CAP_TX);
  } catch (e) {
    if (e instanceof MergeRefused) return e.fail;
    if ((e as { code?: string }).code === "P2002" && /stageKey|applyKey/.test(String((e as { meta?: { target?: unknown } }).meta?.target ?? ""))) {
      const r = await replayOf(prisma, a.stageKey);
      if (r) return r;
    }
    throw e;
  }
}
