/**
 * Card #611 slice 5: apply a reviewed merge into YoSched. Never trusts the page: the file is read,
 * matched and compared again inside ONE write transaction, after every day of every affected
 * month is locked (lockDayCaps, in date order, before any read). Each picked row must:
 *   - still exist in the new comparison (a vanished row is refused, never dropped);
 *   - carry the cell version the page showed (missing → 400; changed since → 409, nothing written);
 *   - place the same value the page showed (a changed file or mapping → 409, review again).
 * Blocking warnings refuse the merge; a warning the page did not show refuses it too. A backup
 * version of each affected month is saved first, then the cells (source "imported"), then the
 * run and its full before/after cells for Undo. The page's apply key makes a retry after a lost
 * reply return the same run instead of merging twice.
 */
import { createHash } from "node:crypto";
import { prisma } from "./prisma";
import { getPayPeriods } from "./pay-periods-server";
import { readScheduleFile } from "./merge-file-read";
import { readLimitsFrom } from "./merge-settings";
import { placedValue, type ReviewPick } from "./merge-review";
import { computeReview, NOTHING_COMPARED, loadMergeData, liveSpan, type LiveRow, type ReviewArgs } from "./merge-review-run";
import { DAY_CAP_TX, dateKeysBetween, lockDayCaps } from "./day-cap-db";
import { saveBackupVersions } from "./versions-db";
import { resolveAutoOverride } from "./assignment-attribution";
import { clearRejections, lockMergeFiles, rejectCells, type RejectItem } from "./merge-rejections";
import type { Prisma } from "@/generated/prisma/client";
import type { Warning } from "./merge-review-run";
import { settleStamp } from "./merge-stamp";
import { chunks, keyBox, onlyKeys } from "./merge-keyed";

export type ApplyArgs = ReviewArgs & {
  picks: Record<string, ReviewPick>;
  /** "staffId|date" → the cell's updatedAt the page showed (null: no cell). */
  versions: Record<string, string | null>;
  /** "staffId|date" → the value the page showed this pick placing (null: removes the cell). */
  expect: Record<string, string | null>;
  seenWarnings: readonly string[];
  /** Cards #631 and #629: the review's key (what it imported and how it read the file); null from
   *  a page older than this. */
  importKey: string | null;
  applyKey: string;
  newFileName: string | null;
  user: { id: string; name: string };
};
export type CellState = {
  shiftTypeId: string; isLocked: boolean; source: string; autoMonth: string | null; autoShiftTypeId: string | null;
  notes: string | null; updatedBy: string | null; updatedAt: string;
} | null;
export type ApplyOk = { ok: true; replay: boolean; runId: string; cells: { staffId: string; date: string }[]; fileId: string | null };
export type ApplyFail = { ok: false; status: number; error: string; stale?: string[]; unseen?: string[]; vanished?: string[] };

export class MergeRefused extends Error {
  constructor(public readonly fail: ApplyFail) { super(fail.error); }
}

const day = (d: Date) => d.toISOString().slice(0, 10);
const asDate = (s: string) => new Date(`${s}T00:00:00Z`);
export const stateOf = (c: LiveRow | null | undefined): CellState => c ? {
  shiftTypeId: c.shiftTypeId, isLocked: c.isLocked, source: c.source, autoMonth: c.autoMonth, autoShiftTypeId: c.autoShiftTypeId,
  notes: c.notes, updatedBy: c.updatedBy, updatedAt: c.updatedAt.toISOString(),
} : null;

/** Every day of every month that holds a date from start to end (the lock set). */
export function monthDays(start: string, end: string): { dates: string[]; months: { year: number; month: number }[] } {
  const months: { year: number; month: number }[] = [];
  for (let y = +start.slice(0, 4), m = +start.slice(5, 7) - 1; y * 12 + m <= +end.slice(0, 4) * 12 + (+end.slice(5, 7) - 1); m === 11 ? (y++, m = 0) : m++) months.push({ year: y, month: m });
  const dates = months.flatMap(({ year, month }) => dateKeysBetween(new Date(Date.UTC(year, month, 1)), new Date(Date.UTC(year, month + 1, 1))));
  return { dates, months };
}

export async function applyMerge(a: ApplyArgs): Promise<ApplyOk | ApplyFail> {
  const read = await readScheduleFile(a.fileName, a.bytes, readLimitsFrom(a.settings));
  if (!read.ok) return { ok: false, status: 400, error: read.error };
  const fileHash = createHash("sha256").update(a.bytes).digest("hex");
  const earlier = await prisma.mergeRun.findUnique({ where: { applyKey: a.applyKey }, select: { id: true, fileId: true, cells: { select: { staffId: true, date: true } } } });
  if (earlier) return { ok: true, replay: true, runId: earlier.id, cells: earlier.cells.map((c) => ({ staffId: c.staffId, date: day(c.date) })), fileId: earlier.fileId };
  // Card #1030 S3: a stamped file's own export is marked as saved before the snapshot below.
  await settleStamp(read, a.fileId ?? null, a.user);
  // getPayPeriods may regenerate rows in a transaction of its own: never inside ours.
  const payPeriods = await getPayPeriods();
  // Every month the checks read (whole pay periods and a day either side), not only the range's.
  const span = liveSpan(a.range, payPeriods);
  const lock = monthDays(span.start, span.end);

  try {
    return await prisma.$transaction(async (tx) => {
      await lockDayCaps(tx, lock.dates); // every day of every affected month, before any read
      // Card #648: (b) of the merge lock order, the file row, so staging and decisions serialize.
      if (a.fileId) await lockMergeFiles(tx, [a.fileId]);
      const again = await tx.mergeRun.findUnique({ where: { applyKey: a.applyKey }, select: { id: true, fileId: true, cells: { select: { staffId: true, date: true } } } });
      if (again) return { ok: true as const, replay: true, runId: again.id, cells: again.cells.map((c) => ({ staffId: c.staffId, date: day(c.date) })), fileId: again.fileId };

      const snap = await loadMergeData(tx, a, payPeriods, { exportDays: a.settings.fileDays });
      if (a.fileId && !snap.file) throw new MergeRefused({ ok: false, status: 409, error: "That file was forgotten in Settings. Choose the file again." });
      const c = computeReview(a, read.sheets, fileHash, snap, { defaults: false });
      if (!c.ok) throw new MergeRefused(c);
      if (c.match.datesSeen.length === 0) throw new MergeRefused({ ok: false, status: 400, error: NOTHING_COMPARED });
      // Card #631 (review #3716): the columns imported must be the ones the review showed, or a
      // newly imported column could move agreed values nobody saw.
      if (a.importKey !== c.importKey) throw new MergeRefused({ ok: false, status: 409, error: "What the import reads from the file changed after the review (the columns it imports, a remembered name or code, or a saved layout). Review again." });

      const rowByKey = new Map<string, (typeof c.rows)[number]>(c.rows.map((r) => [`${r.staffId}|${r.date}`, r]));
      const vanished: string[] = [];
      const staleKeys: string[] = [];
      const writes: { key: string; staffId: string; date: string; shiftTypeId: string | null }[] = [];
      for (const [k, pick] of Object.entries(a.picks)) {
        const row = rowByKey.get(k);
        const wantsChange = pick === "file" || typeof pick === "object";
        if (!row) { if (wantsChange) vanished.push(k); continue; }
        const p = placedValue(row, pick);
        // An explicit file pick that no longer places anything (the cell went blank, an option is
        // gone) is refused like a vanished row, never silently skipped while the rest commits.
        if (!p.change) { if (wantsChange) vanished.push(k); continue; }
        if (!(k in a.versions) || !(k in a.expect)) throw new MergeRefused({ ok: false, status: 400, error: "The page did not say what it showed for every pick. Review again." });
        if (a.expect[k] !== p.shiftTypeId) { vanished.push(k); continue; }
        const now = c.live.get(k);
        if ((now ? now.updatedAt.toISOString() : null) !== a.versions[k]) { staleKeys.push(k); continue; }
        writes.push({ key: k, staffId: row.staffId, date: row.date, shiftTypeId: p.shiftTypeId });
      }
      if (vanished.length) throw new MergeRefused({ ok: false, status: 409, error: "The file or its columns no longer give what the review showed. Review again.", vanished });
      if (staleKeys.length) throw new MergeRefused({ ok: false, status: 409, error: "Someone changed the schedule after the review. Review again.", stale: staleKeys });

      // Agreed values move forward (slice 6a) only for a file identity, where both sides now agree:
      // cells that already agreed, and every applied file pick except an option chosen from a file
      // that contradicts itself (the file still disagrees there).
      const remember = !!(snap.file || a.newFileName);
      if (writes.length === 0 && !(remember && c.equal.length > 0)) {
        throw new MergeRefused({ ok: false, status: 400, error: "No difference is set to take the file's value." });
      }
      const agreed = new Map<string, { staffId: string; date: string; value: string | null }>();
      for (const e of c.equal) agreed.set(`${e.staffId}|${e.date}`, { staffId: e.staffId, date: e.date, value: e.shiftTypeId });
      for (const w of writes) if (rowByKey.get(w.key)?.class !== "in-file-conflict") agreed.set(w.key, { staffId: w.staffId, date: w.date, value: w.shiftTypeId });
      const run = await commitMerge(tx, {
        file: snap.file, newFileName: a.newFileName, label: snap.file?.name ?? a.newFileName ?? a.fileName, user: a.user, fileName: a.fileName, fileHash,
        range: a.range, direction: "into-yosched", applyKey: a.applyKey, writes, live: c.live, warnings: c.warnings, seenWarnings: a.seenWarnings,
        agreed: [...agreed.values()], baselines: snap.baselines ?? [], rejects: [], historyDays: a.settings.historyDays,
      });
      const fileId = run.fileId;
      return { ok: true as const, replay: false, runId: run.runId, cells: writes.map((w) => ({ staffId: w.staffId, date: w.date })), fileId };
    }, DAY_CAP_TX);
  } catch (e) {
    if (e instanceof MergeRefused) return e.fail;
    if ((e as { code?: string }).code === "P2002" && String((e as { meta?: { target?: unknown } }).meta?.target ?? "").includes("applyKey")) {
      const run = await prisma.mergeRun.findUnique({ where: { applyKey: a.applyKey }, select: { id: true, fileId: true, cells: { select: { staffId: true, date: true } } } });
      if (run) return { ok: true, replay: true, runId: run.id, cells: run.cells.map((x) => ({ staffId: x.staffId, date: day(x.date) })), fileId: run.fileId };
    }
    throw e;
  }
}

type Tx = Prisma.TransactionClient;
export type MergeWrite = { key: string; staffId: string; date: string; shiftTypeId: string | null };
export type CommitInput = {
  /** The file identity (locked by the caller), or null for an unnamed file. */
  file: { id: string; name: string } | null;
  /** Apply only: a name for a new file identity, created here. */
  newFileName: string | null;
  label: string;
  user: { id: string; name: string };
  fileName: string;
  fileHash: string;
  range: { start: string; end: string };
  direction: "into-yosched" | "decide";
  applyKey: string;
  writes: readonly MergeWrite[];
  /** The live cells read under the locks ("staffId|date"). */
  live: ReadonlyMap<string, LiveRow>;
  /** Rule checks on the whole proposed schedule, per written cell. */
  warnings: ReadonlyMap<string, readonly Warning[]>;
  seenWarnings: readonly string[];
  /** Cells where both sides now agree: the agreed value moves to these (a named file only). */
  agreed: readonly { staffId: string; date: string; value: string | null }[];
  /** The file's agreed values as read under the locks (the before-image for Undo). */
  baselines: readonly { staffId: string; date: Date; value: string | null; revision?: string | null }[];
  /** Card #648: "YoSched is right" for these cells (a reject on the schedule). */
  rejects: readonly RejectItem[];
  extraCounts?: Record<string, number>;
  historyDays: number;
};

/** A blocking warning refuses; a warning the page did not show refuses with its id. */
export function refuseUnseen(writes: readonly MergeWrite[], warnings: ReadonlyMap<string, readonly Warning[]>, seenWarnings: readonly string[]): void {
  const seen = new Set(seenWarnings);
  const unseen: string[] = [];
  for (const w of writes) {
    for (const warning of warnings.get(w.key) ?? []) {
      if (warning.blocking) throw new MergeRefused({ ok: false, status: 409, error: `${warning.message} This must be resolved before importing.` });
      if (!seen.has(warning.id)) unseen.push(warning.id);
    }
  }
  if (unseen.length) throw new MergeRefused({ ok: false, status: 409, error: "There are warnings the review did not show. Review again.", unseen });
}

/**
 * Card #648 slice 3: the ONE commit of a merge, shared by Apply (the file read again) and the
 * decisions on the schedule (stored file changes). Runs inside the caller's transaction, after the
 * merge lock order and every check of its source. Warnings, then a backup version of each changed
 * month, the cells (source "imported"), the run with full before/after cells, the agreed values
 * with their before-image, the rejections cleared where both sides agree and remembered where
 * YoSched was kept, and old history pruned.
 */
export async function commitMerge(tx: Tx, k: CommitInput): Promise<{ runId: string; fileId: string | null }> {
  refuseUnseen(k.writes, k.warnings, k.seenWarnings);
  const { writes } = k;
  if (writes.length) {
    const changedMonths = monthDays(writes.reduce((m, w) => (w.date < m ? w.date : m), writes[0].date), writes.reduce((m, w) => (w.date > m ? w.date : m), writes[0].date)).months;
    await saveBackupVersions(tx, changedMonths, `Auto-backup before importing ${k.label}`.slice(0, 200));
  }

  let fileId = k.file?.id ?? null;
  if (!fileId && k.newFileName) {
    try {
      fileId = (await tx.mergeFile.create({ data: { name: k.newFileName }, select: { id: true } })).id;
    } catch (e) {
      if ((e as { code?: string }).code === "P2002") throw new MergeRefused({ ok: false, status: 409, error: `A file named "${k.newFileName}" already exists. Choose it under Change.` });
      throw e;
    }
  }

  const cells: { staffId: string; date: Date; before: CellState; after: CellState }[] = [];
  for (const w of writes) {
    const before = k.live.get(w.key) ?? null;
    const where = { staffId_date: { staffId: w.staffId, date: asDate(w.date) } };
    let after: CellState = null;
    if (w.shiftTypeId === null) {
      const { count } = await tx.assignment.deleteMany({ where: { staffId: w.staffId, date: asDate(w.date), isLocked: false } });
      if (before && count !== 1) throw new MergeRefused({ ok: false, status: 409, error: "Someone changed the schedule after the review. Review again.", stale: [w.key] });
    } else {
      const row = await tx.assignment.upsert({
        where,
        update: { shiftTypeId: w.shiftTypeId, source: "imported", updatedBy: k.user.id, autoShiftTypeId: resolveAutoOverride(before, w.shiftTypeId) },
        create: { staffId: w.staffId, date: asDate(w.date), shiftTypeId: w.shiftTypeId, source: "imported", updatedBy: k.user.id },
      });
      after = stateOf(row as LiveRow);
    }
    cells.push({ staffId: w.staffId, date: asDate(w.date), before: stateOf(before), after });
  }

  const agreed = fileId ? k.agreed : [];
  const placed = writes.filter((w) => w.shiftTypeId !== null).length;
  const run = await tx.mergeRun.create({
    data: {
      fileId, fileLabel: k.label, userId: k.user.id, userName: k.user.name, fileName: k.fileName.slice(0, 200), fileHash: k.fileHash,
      rangeStart: asDate(k.range.start), rangeEnd: asDate(k.range.end), direction: k.direction,
      counts: { placed, removed: writes.length - placed, agreed: agreed.length, ...(k.rejects.length ? { rejected: k.rejects.length } : {}), ...(k.extraCounts ?? {}) },
      applyKey: k.applyKey,
    },
    select: { id: true },
  });
  if (fileId && agreed.length) {
    const prior = new Map<string, { value: string | null; revision: string | null }>(
      k.baselines.map((b) => [`${b.staffId}|${day(b.date)}`, { value: b.value, revision: b.revision ?? null }]),
    );
    // Card #1034: a full-year Show agrees on up to 366 days × the roster, so no OR branch per cell (2 bind
    // parameters each: Prisma P2029). Read the box, keep the exact keys, delete by id and write in chunks.
    const keys = agreed.map((t) => ({ staffId: t.staffId, date: asDate(t.date) }));
    const old = onlyKeys(await tx.mergeBaseline.findMany({ where: { fileId, ...keyBox(keys)! }, select: { id: true, staffId: true, date: true } }), keys);
    for (const ids of chunks(old.map((b) => b.id))) await tx.mergeBaseline.deleteMany({ where: { id: { in: ids } } });
    for (const part of chunks(agreed)) {
      await tx.mergeBaseline.createMany({ data: part.map((t) => ({ fileId: fileId!, staffId: t.staffId, date: asDate(t.date), value: t.value, revision: run.id })) });
    }
    for (const part of chunks(agreed)) {
      await tx.mergeRunBaseline.createMany({
        data: part.map((t) => {
          const was = prior.get(`${t.staffId}|${t.date}`);
          return { runId: run.id, staffId: t.staffId, date: asDate(t.date), existed: !!was, before: was?.value ?? null, beforeRevision: was?.revision ?? null, after: t.value, afterRevision: run.id };
        }),
      });
    }
    // Card #648: both sides now agree on these cells, so a rejection remembered there is cleared
    // (a tombstone carrying this run, which Undo restores by compare-and-set).
    await clearRejections(tx, fileId, run.id, agreed);
  }
  if (fileId && k.rejects.length) await rejectCells(tx, fileId, run.id, k.rejects);
  // A Forget from a page loaded before this merge must now be refused (its version is stale).
  if (fileId && (agreed.length || k.rejects.length)) await tx.mergeFile.update({ where: { id: fileId }, data: { updatedAt: new Date() } });
  for (const part of chunks(cells)) {
    await tx.mergeRunCell.createMany({ data: part.map((x) => ({ runId: run.id, staffId: x.staffId, date: x.date, before: x.before ?? undefined, after: x.after ?? undefined })) });
  }
  await tx.mergeRun.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - k.historyDays * 86_400_000) } } });
  return { runId: run.id, fileId };
}
