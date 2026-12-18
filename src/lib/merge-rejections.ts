/**
 * Card #648: rejections remembered per file, person and day ("YoSched's value is right while the
 * file proposes this"). Every write happens inside the caller's transaction, AFTER the lock order
 * every merge route uses: (a) day caps, (b) the merge_files rows FOR UPDATE in id order
 * (lockMergeFiles), (c) the merge_imports rows in id order.
 *
 * Each write carries a revision (the run that made it) and is journaled on the run with what was
 * there before (merge_run_rejections), so Undo puts a rejection back only while the row still
 * carries that run's revision. Clearing never deletes: it leaves a tombstone (cleared) with the
 * clearing run's revision, which is what lets Undo of that run restore the rejection (review #3816).
 */
import type { Prisma } from "@/generated/prisma/client";
import { chunks, keyBox, onlyKeys } from "./merge-keyed";

type Tx = Prisma.TransactionClient;
export type CellKey = { staffId: string; date: string };
export type RejectItem = CellKey & { proposalKey: string; yoschedValue: string | null };

const asDate = (s: string) => new Date(`${s}T00:00:00Z`);
const day = (d: Date) => d.toISOString().slice(0, 10);
const keyOf = (staffId: string, date: Date | string) => `${staffId}|${typeof date === "string" ? date : day(date)}`;

/** (b) of the lock order: the merge_files rows, FOR UPDATE, in id order. */
export async function lockMergeFiles(tx: Tx, ids: readonly string[]): Promise<void> {
  const sorted = [...new Set(ids)].sort();
  for (const id of sorted) await tx.$queryRaw`SELECT id FROM "merge_files" WHERE id = ${id} FOR UPDATE`;
}

async function rowsAt(tx: Tx, fileId: string, cells: readonly CellKey[]) {
  if (cells.length === 0) return new Map<string, Awaited<ReturnType<Tx["mergeRejection"]["findMany"]>>[number]>();
  // Card #1034: clearRejections gets every agreed cell of a Show (up to 366 days × the roster), so read the box
  // and keep the exact keys; never one OR branch per cell (Prisma P2029).
  const keys = cells.map((c) => ({ staffId: c.staffId, date: asDate(c.date) }));
  const rows = onlyKeys(await tx.mergeRejection.findMany({ where: { fileId, ...keyBox(keys)! } }), keys);
  return new Map(rows.map((r) => [keyOf(r.staffId, r.date), r] as const));
}

/** Remember "YoSched is right" for each item, as run `runId` (replacing any earlier rejection). */
export async function rejectCells(tx: Tx, fileId: string, runId: string, items: readonly RejectItem[]): Promise<void> {
  if (items.length === 0) return;
  const prior = await rowsAt(tx, fileId, items);
  for (const it of items) {
    const data = { proposalKey: it.proposalKey, yoschedValue: it.yoschedValue, cleared: false, revision: runId, runId };
    await tx.mergeRejection.upsert({
      where: { fileId_staffId_date: { fileId, staffId: it.staffId, date: asDate(it.date) } },
      update: data,
      create: { fileId, staffId: it.staffId, date: asDate(it.date), ...data },
    });
  }
  for (const part of chunks(items)) {
    await tx.mergeRunRejection.createMany({
      data: part.map((it) => {
        const was = prior.get(keyOf(it.staffId, it.date));
        return {
          runId, staffId: it.staffId, date: asDate(it.date), existed: !!was, beforeCleared: was?.cleared ?? false,
          beforeKey: was?.proposalKey ?? null, beforeYosched: was?.yoschedValue ?? null, beforeRevision: was?.revision ?? null,
          beforeRunId: was?.runId ?? null, afterRevision: runId,
        };
      }),
    });
  }
}

/** Clear the live rejections at these cells (the file's value was taken, or both sides agree):
 *  each becomes a tombstone carrying run `runId`. Returns how many were cleared. */
export async function clearRejections(tx: Tx, fileId: string, runId: string, cells: readonly CellKey[]): Promise<number> {
  const live = [...(await rowsAt(tx, fileId, cells)).values()].filter((r) => !r.cleared);
  for (const r of live) await tx.mergeRejection.update({ where: { id: r.id }, data: { cleared: true, revision: runId, runId } });
  for (const part of chunks(live)) {
    await tx.mergeRunRejection.createMany({
      data: part.map((r) => ({
        runId, staffId: r.staffId, date: r.date, existed: true, beforeCleared: false, beforeKey: r.proposalKey,
        beforeYosched: r.yoschedValue, beforeRevision: r.revision, beforeRunId: r.runId, afterRevision: runId,
      })),
    });
  }
  return live.length;
}

export type RunRejection = {
  staffId: string; date: Date; existed: boolean; beforeCleared: boolean; beforeKey: string | null;
  beforeYosched: string | null; beforeRevision: string | null; beforeRunId: string | null; afterRevision: string;
};

/** Undo a run's rejection writes, each by compare-and-set: a row goes back only while it still
 *  carries the run's revision (a later decision or upload replaced the others: left alone). A
 *  forgotten file identity is never recreated. Returns what was restored and left alone. */
export async function undoRejections(tx: Tx, fileId: string | null, journal: readonly RunRejection[]): Promise<{ restored: number; leftAlone: number }> {
  if (journal.length === 0) return { restored: 0, leftAlone: 0 };
  if (!fileId) return { restored: 0, leftAlone: journal.length };
  const now = await rowsAt(tx, fileId, journal.map((j) => ({ staffId: j.staffId, date: day(j.date) })));
  let restored = 0;
  let leftAlone = 0;
  for (const j of journal) {
    const cur = now.get(keyOf(j.staffId, j.date));
    if (!cur || cur.revision !== j.afterRevision) { leftAlone++; continue; }
    if (!j.existed || j.beforeKey === null || j.beforeRevision === null) {
      await tx.mergeRejection.delete({ where: { id: cur.id } });
    } else {
      await tx.mergeRejection.update({
        where: { id: cur.id },
        data: { proposalKey: j.beforeKey, yoschedValue: j.beforeYosched, cleared: j.beforeCleared, revision: j.beforeRevision, runId: j.beforeRunId },
      });
    }
    restored++;
  }
  return { restored, leftAlone };
}
