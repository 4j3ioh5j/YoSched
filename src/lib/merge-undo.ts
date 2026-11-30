/**
 * Card #611 slice 5: Undo one merge. Every day of the affected months is locked first (the same
 * lock every assignment writer takes); the run is claimed with a compare-and-set, so it is undone
 * once. A cell goes back only when it is EXACTLY as the merge left it: the same shift, lock,
 * provenance, notes, author and time (field by field, never by raw JSON, whose key order the
 * database may change). Anything else (a notes edit, an edit away and back, a lock, a delete) is
 * left alone and listed. A backup version of each month comes before the writes. Scheduling
 * rules are not re-checked: Undo returns cells to what they were before the merge.
 */
import { prisma } from "./prisma";
import { DAY_CAP_TX, lockDayCaps } from "./day-cap-db";
import { saveBackupVersions } from "./versions-db";
import { addDays } from "./merge-review-run";
import { monthDays, stateOf, type CellState } from "./merge-apply";

export type UndoResult =
  | { ok: true; state: "full" | "partial"; restored: { staffId: string; date: string }[]; leftAlone: { staffId: string; date: string }[] }
  | { ok: false; status: number; error: string };

const FIELDS = ["shiftTypeId", "isLocked", "source", "autoMonth", "autoShiftTypeId", "notes", "updatedBy", "updatedAt"] as const;
const day = (d: Date) => d.toISOString().slice(0, 10);

function asState(v: unknown): CellState {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  return Object.fromEntries(FIELDS.map((f) => [f, o[f] ?? null])) as unknown as CellState;
}
const same = (a: CellState, b: CellState) =>
  a === null || b === null ? a === b : FIELDS.every((f) => (a as Record<string, unknown>)[f] === (b as Record<string, unknown>)[f]);

class Refused extends Error { constructor(public readonly status: number, msg: string) { super(msg); } }

export async function undoMerge(runId: string, user: { id: string }): Promise<UndoResult> {
  const head = await prisma.mergeRun.findUnique({ where: { id: runId }, select: { id: true, cells: { select: { date: true } } } });
  if (!head) return { ok: false, status: 404, error: "That merge is no longer in the history." };
  const dates = head.cells.map((c) => day(c.date)).sort();
  if (dates.length === 0) return { ok: false, status: 409, error: "That merge changed nothing to undo." };
  const lock = monthDays(addDays(dates[0], -1), addDays(dates[dates.length - 1], 1));

  try {
    return await prisma.$transaction(async (tx) => {
      await lockDayCaps(tx, lock.dates); // before any read
      const run = await tx.mergeRun.findUnique({ where: { id: runId }, select: { id: true, undoState: true, cells: { select: { staffId: true, date: true, before: true, after: true } } } });
      if (!run) throw new Refused(404, "That merge is no longer in the history.");
      const current = await tx.assignment.findMany({
        where: { OR: run.cells.map((c) => ({ staffId: c.staffId, date: c.date })) },
        select: { id: true, staffId: true, date: true, shiftTypeId: true, isLocked: true, source: true, autoMonth: true, autoShiftTypeId: true, notes: true, updatedBy: true, updatedAt: true },
      });
      const now = new Map(current.map((c) => [`${c.staffId}|${day(c.date)}`, c] as const));
      const restore: { staffId: string; date: Date; before: CellState }[] = [];
      const leftAlone: { staffId: string; date: string }[] = [];
      for (const c of run.cells) {
        const live = stateOf(now.get(`${c.staffId}|${day(c.date)}`) as never);
        if (same(live, asState(c.after))) restore.push({ staffId: c.staffId, date: c.date, before: asState(c.before) });
        else leftAlone.push({ staffId: c.staffId, date: day(c.date) });
      }
      const state = leftAlone.length === 0 ? "full" : "partial";
      // Claim the run (undone once): a second Undo, or one racing this, finds it no longer "none".
      const { count } = await tx.mergeRun.updateMany({ where: { id: runId, undoState: "none" }, data: { undoState: state, undoneAt: new Date() } });
      if (count === 0) throw new Refused(409, "That merge was already undone.");

      if (restore.length) {
        const ds = restore.map((r) => day(r.date)).sort();
        await saveBackupVersions(tx, monthDays(ds[0], ds[ds.length - 1]).months, "Auto-backup before undoing a file merge");
      }
      for (const r of restore) {
        if (r.before === null) {
          await tx.assignment.deleteMany({ where: { staffId: r.staffId, date: r.date, isLocked: false } });
        } else {
          const data = {
            shiftTypeId: r.before.shiftTypeId, isLocked: r.before.isLocked, source: r.before.source, autoMonth: r.before.autoMonth,
            autoShiftTypeId: r.before.autoShiftTypeId, notes: r.before.notes, updatedBy: user.id,
          };
          await tx.assignment.upsert({ where: { staffId_date: { staffId: r.staffId, date: r.date } }, update: data, create: { staffId: r.staffId, date: r.date, ...data } });
        }
      }
      return { ok: true as const, state, restored: restore.map((r) => ({ staffId: r.staffId, date: day(r.date) })), leftAlone };
    }, DAY_CAP_TX);
  } catch (e) {
    if (e instanceof Refused) return { ok: false, status: e.status, error: e.message };
    throw e;
  }
}
