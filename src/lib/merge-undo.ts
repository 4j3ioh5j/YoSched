/**
 * Card #611 slice 5: Undo one merge. Every day of the affected months is locked first (the same
 * lock every assignment writer takes); the run is claimed with a compare-and-set, so it is undone
 * once. A cell goes back only when it is EXACTLY as the merge left it: the same shift, lock,
 * provenance, notes, author and time (field by field, never by raw JSON, whose key order the
 * database may change). Anything else (a notes edit, an edit away and back, a lock, a delete) is
 * left alone and listed. A backup version of each month comes before the writes. Scheduling
 * rules are not re-checked: Undo returns cells to what they were before the merge.
 */
import { randomUUID } from "node:crypto";
import { prisma } from "./prisma";
import { DAY_CAP_TX, lockDayCaps } from "./day-cap-db";
import { saveBackupVersions } from "./versions-db";
import { checkRows, liveSpan, loadMergeData, type LiveRow } from "./merge-review-run";
import { monthDays, stateOf, type CellState } from "./merge-apply";
import { getPayPeriods } from "./pay-periods-server";
import { MERGE_SETTINGS_DEFAULTS, type MergeSettings } from "./merge-settings";
import type { DiffRow } from "./merge-file-diff";
import type { ReviewPick } from "./merge-review";
import { lockMergeFiles, undoRejections } from "./merge-rejections";
import { cellKey, chunks, keyBox, onlyKeys } from "./merge-keyed";

export type UndoResult =
  | {
    ok: true; state: "full" | "partial"; restored: { staffId: string; date: string }[];
    leftAlone: { staffId: string; date: string; why: "changed" | "deleted" }[];
    /** Scheduling rules the restored cells break: reported, never blocking. */
    warnings: string[];
    /** Agreed values not put back: a later agreement replaced them, or the file was forgotten. */
    agreedLeftAlone: number;
    /** Card #648: remembered rejections not put back (a later decision or upload replaced them). */
    rejectionsLeftAlone: number;
    /** Card #648 slice 3: file changes put back on the schedule, and those a newer upload replaced. */
    pendingRestored: number;
    pendingLeftAlone: number;
  }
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

export async function undoMerge(runId: string, user: { id: string }, settings: MergeSettings = MERGE_SETTINGS_DEFAULTS): Promise<UndoResult> {
  const head = await prisma.mergeRun.findUnique({ where: { id: runId }, select: { id: true, direction: true, fileId: true, cells: { select: { date: true } }, baselines: { select: { date: true } }, rejections: { select: { date: true } } } });
  if (!head) return { ok: false, status: 404, error: "That import is no longer in the history." };
  // Every date the run touched: its schedule cells, its agreed values AND (card #648) its remembered
  // rejections, so a run that only rejected is undoable.
  // Card #648 slice 3: and the file changes it decided on the schedule.
  const decidedHead = await prisma.mergePendingCell.findMany({ where: { decisionRunId: runId }, select: { date: true } });
  const dates = [...head.cells, ...head.baselines, ...(head.rejections ?? []), ...decidedHead].map((c) => day(c.date)).sort();
  // Card #611 slice 6b-2b: undoing a "marked as saved" confirmation always works, even one that
  // agreed nothing: it makes that download confirmable again (review #3656).
  const confirmRun = head.direction === "confirm-export";
  if (dates.length === 0 && !confirmRun) return { ok: false, status: 409, error: "That import changed nothing to undo." };
  // getPayPeriods may regenerate rows in a transaction of its own: never inside ours.
  const payPeriods = dates.length ? await getPayPeriods() : [];
  const span = dates.length ? liveSpan({ start: dates[0], end: dates[dates.length - 1] }, payPeriods) : null;
  const lock = span ? monthDays(span.start, span.end) : { dates: [] as string[] }; // every month the rule report reads

  try {
    return await prisma.$transaction(async (tx) => {
      if (lock.dates.length) await lockDayCaps(tx, lock.dates); // before any read
      // Card #648: (b) of the merge lock order, the file row.
      if (head.fileId) await lockMergeFiles(tx, [head.fileId]);
      // Card #648 slice 3: (c) the imports of the file changes this run decided, in id order.
      const decidedIds = await tx.mergePendingCell.findMany({ where: { decisionRunId: runId }, select: { importId: true } });
      for (const id of [...new Set(decidedIds.map((c) => c.importId))].sort()) await tx.$queryRaw`SELECT id FROM "merge_imports" WHERE id = ${id} FOR UPDATE`;
      const decided = decidedIds.length === 0 ? [] : await tx.mergePendingCell.findMany({
        where: { decisionRunId: runId },
        select: { id: true, importId: true, import: { select: { id: true, generation: true, closedAt: true, closedByRunId: true, file: { select: { importGeneration: true } } } } },
      });
      // A decided cell goes back to pending only while its upload is still the file's current one
      // (open, or closed by this run); a newer upload replaced the others (review #3813).
      const currentImport = (i: (typeof decided)[number]["import"]) => i.generation === i.file.importGeneration && (i.closedAt === null || i.closedByRunId === runId);
      const backToPending = decided.filter((c) => currentImport(c.import));
      const pendingLeftAlone = decided.length - backToPending.length;
      const run = await tx.mergeRun.findUnique({
        where: { id: runId },
        select: {
          id: true, undoState: true, fileId: true,
          cells: { select: { staffId: true, date: true, before: true, after: true } },
          baselines: { select: { staffId: true, date: true, existed: true, before: true, beforeRevision: true, after: true, afterRevision: true } },
          rejections: { select: { staffId: true, date: true, existed: true, beforeCleared: true, beforeKey: true, beforeYosched: true, beforeRevision: true, beforeRunId: true, afterRevision: true } },
        },
      });
      if (!run) throw new Refused(404, "That import is no longer in the history.");
      // Card #1034: a full-year Show's run holds up to 366 days × the roster: read the box and keep the exact
      // cells, never one OR branch per cell (Prisma P2029).
      const current = run.cells.length === 0 ? [] : onlyKeys(await tx.assignment.findMany({
        where: { ...keyBox(run.cells)! },
        select: { id: true, staffId: true, date: true, shiftTypeId: true, isLocked: true, source: true, autoMonth: true, autoShiftTypeId: true, notes: true, updatedBy: true, updatedAt: true },
      }), run.cells);
      const now = new Map(current.map((c) => [`${c.staffId}|${day(c.date)}`, c] as const));
      // A person or shift deleted since the merge cannot take a cell back (no foreign key to point at).
      const [staffRows, shiftRows] = await Promise.all([tx.staff.findMany({ select: { id: true } }), tx.shiftType.findMany({ select: { id: true } })]);
      const staffIds = new Set(staffRows.map((x) => x.id));
      const shiftIds = new Set(shiftRows.map((x) => x.id));
      const restore: { staffId: string; date: Date; before: CellState; current: string | null }[] = [];
      const leftAlone: { staffId: string; date: string; why: "changed" | "deleted" }[] = [];
      for (const c of run.cells) {
        const cur = now.get(`${c.staffId}|${day(c.date)}`);
        const before = asState(c.before);
        if (!same(stateOf(cur as never), asState(c.after))) leftAlone.push({ staffId: c.staffId, date: day(c.date), why: "changed" });
        else if (before && (!staffIds.has(c.staffId) || !shiftIds.has(before.shiftTypeId))) leftAlone.push({ staffId: c.staffId, date: day(c.date), why: "deleted" });
        else restore.push({ staffId: c.staffId, date: c.date, before, current: cur?.shiftTypeId ?? null });
      }
      // The scheduling rules the restored cells break, on the whole resulting schedule: reported only.
      let warnings: string[] = [];
      if (restore.length) {
        const snap = await loadMergeData(tx, { range: { start: dates[0], end: dates[dates.length - 1] }, fileId: null }, payPeriods);
        const rows = restore.map((r) => ({
          staffId: r.staffId, date: day(r.date), class: "file-only", yosched: r.current,
          file: r.before ? { kind: "shift", shiftTypeId: r.before.shiftTypeId } : { kind: "none" }, baseline: null, from: "staff", at: [],
        }) as unknown as DiffRow);
        const picks = new Map<string, ReviewPick>(rows.map((r) => [`${r.staffId}|${r.date}`, "file"]));
        const live = new Map<string, LiveRow>((snap.cells ?? []).map((c) => [`${c.staffId}|${day(c.date)}`, c]));
        const found = checkRows(snap, rows, picks, live, settings);
        warnings = [...new Set([...found.values()].flat().map((w) => w.message))];
      }
      // Agreed values: put back only while each still carries this run's revision; a forgotten file
      // identity is never recreated or matched by name.
      let agreedLeftAlone = 0;
      const agreedBack: typeof run.baselines = [];
      const currentAgreed = new Map<string, { id: string; revision: string | null }>();
      if (run.baselines.length && !run.fileId) agreedLeftAlone = run.baselines.length;
      else if (run.baselines.length) {
        // Review #7436: a stamped export's confirmation holds up to a year × the roster; read the box
        // (its staff × its dates) and keep the exact cells, never one query parameter per cell.
        const now = onlyKeys(await tx.mergeBaseline.findMany({
          where: { fileId: run.fileId!, ...keyBox(run.baselines)! },
          select: { id: true, staffId: true, date: true, revision: true },
        }), run.baselines);
        for (const b of now) currentAgreed.set(cellKey(b.staffId, b.date), b);
        for (const b of run.baselines) {
          if (currentAgreed.get(cellKey(b.staffId, b.date))?.revision === b.afterRevision) agreedBack.push(b);
          else agreedLeftAlone++;
        }
      }
      // Card #648: remembered rejections, each by compare-and-set on its revision.
      const rej = await undoRejections(tx, run.fileId, run.rejections ?? []);
      const state = leftAlone.length === 0 && agreedLeftAlone === 0 && rej.leftAlone === 0 && pendingLeftAlone === 0 ? "full" : "partial";
      // Claim the run (undone once): a second Undo, or one racing this, finds it no longer "none".
      const { count } = await tx.mergeRun.updateMany({ where: { id: runId, undoState: "none" }, data: { undoState: state, undoneAt: new Date() } });
      if (count === 0) throw new Refused(409, "That import was already undone.");

      if (restore.length) {
        const ds = restore.map((r) => day(r.date)).sort();
        await saveBackupVersions(tx, monthDays(ds[0], ds[ds.length - 1]).months, "Auto-backup before undoing a file import");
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
      // Each agreed value this run wrote (still carrying its revision, read above) goes; the ones that
      // existed before come back as they were. In bounded chunks (review #7436), not one query per cell.
      const ours = agreedBack.flatMap((b) => currentAgreed.get(cellKey(b.staffId, b.date))?.id ?? []);
      for (const ids of chunks(ours)) await tx.mergeBaseline.deleteMany({ where: { id: { in: ids } } });
      for (const part of chunks(agreedBack.filter((b) => b.existed))) {
        await tx.mergeBaseline.createMany({ data: part.map((b) => ({ fileId: run.fileId!, staffId: b.staffId, date: b.date, value: b.before, revision: b.beforeRevision })) });
      }
      if (agreedBack.length) await tx.mergeFile.update({ where: { id: run.fileId! }, data: { updatedAt: new Date() } });
      if (backToPending.length) {
        for (const c of backToPending) {
          await tx.mergePendingCell.updateMany({
            where: { id: c.id, decisionRunId: runId },
            data: { status: "pending", revision: randomUUID(), decisionRunId: null, decidedAt: null, decidedBy: null },
          });
        }
        const reopen = [...new Set(backToPending.filter((c) => c.import.closedByRunId === runId).map((c) => c.importId))];
        for (const id of reopen) await tx.mergeImport.updateMany({ where: { id, closedByRunId: runId }, data: { closedAt: null, closedByRunId: null } });
      }
      if (confirmRun) {
        // Card #1030 S3: an undone automatic confirmation is never made again by the file's stamp
        // (the next import would otherwise redo it); the export waits for Mark as saved instead.
        await tx.mergeExport.updateMany({ where: { confirmedRunId: runId, confirmMode: "stamp" }, data: { confirmedAt: null, confirmedRunId: null, confirmMode: "stamp-undone" } });
        await tx.mergeExport.updateMany({ where: { confirmedRunId: runId }, data: { confirmedAt: null, confirmedRunId: null } });
      }
      return { ok: true as const, state, restored: restore.map((r) => ({ staffId: r.staffId, date: day(r.date) })), leftAlone, warnings, agreedLeftAlone, rejectionsLeftAlone: rej.leftAlone,
        pendingRestored: backToPending.length, pendingLeftAlone };
    }, DAY_CAP_TX);
  } catch (e) {
    if (e instanceof Refused) return { ok: false, status: e.status, error: e.message };
    throw e;
  }
}
