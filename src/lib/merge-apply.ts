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
import { clearRejections, lockMergeFiles } from "./merge-rejections";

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
      if (a.importKey !== c.importKey) throw new MergeRefused({ ok: false, status: 409, error: "What the merge reads from the file changed after the review (the columns it imports, a remembered name or code, or a saved layout). Review again." });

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

      const seen = new Set(a.seenWarnings);
      const unseen: string[] = [];
      for (const w of writes) {
        for (const warning of c.warnings.get(w.key) ?? []) {
          if (warning.blocking) throw new MergeRefused({ ok: false, status: 409, error: `${warning.message} This must be resolved before merging.` });
          if (!seen.has(warning.id)) unseen.push(warning.id);
        }
      }
      if (unseen.length) throw new MergeRefused({ ok: false, status: 409, error: "There are warnings the review did not show. Review again.", unseen });

      // Agreed values move forward (slice 6a) only for a file identity, where both sides now agree:
      // cells that already agreed, and every applied file pick except an option chosen from a file
      // that contradicts itself (the file still disagrees there).
      const remember = !!(snap.file || a.newFileName);
      if (writes.length === 0 && !(remember && c.equal.length > 0)) {
        throw new MergeRefused({ ok: false, status: 400, error: "No difference is set to take the file's value." });
      }
      const label = snap.file?.name ?? a.newFileName ?? a.fileName;
      if (writes.length) {
        const changedMonths = monthDays(writes.reduce((m, w) => (w.date < m ? w.date : m), writes[0].date), writes.reduce((m, w) => (w.date > m ? w.date : m), writes[0].date)).months;
        await saveBackupVersions(tx, changedMonths, `Auto-backup before merging ${label}`.slice(0, 200));
      }

      let fileId = snap.file?.id ?? null;
      if (!fileId && a.newFileName) {
        try {
          fileId = (await tx.mergeFile.create({ data: { name: a.newFileName }, select: { id: true } })).id;
        } catch (e) {
          if ((e as { code?: string }).code === "P2002") throw new MergeRefused({ ok: false, status: 409, error: `A file named "${a.newFileName}" already exists. Choose it from the list.` });
          throw e;
        }
      }

      const cells: { staffId: string; date: Date; before: CellState; after: CellState }[] = [];
      for (const w of writes) {
        const before = c.live.get(w.key) ?? null;
        const where = { staffId_date: { staffId: w.staffId, date: asDate(w.date) } };
        let after: CellState = null;
        if (w.shiftTypeId === null) {
          const { count } = await tx.assignment.deleteMany({ where: { staffId: w.staffId, date: asDate(w.date), isLocked: false } });
          if (before && count !== 1) throw new MergeRefused({ ok: false, status: 409, error: "Someone changed the schedule after the review. Review again.", stale: [w.key] });
        } else {
          const row = await tx.assignment.upsert({
            where,
            update: { shiftTypeId: w.shiftTypeId, source: "imported", updatedBy: a.user.id, autoShiftTypeId: resolveAutoOverride(before, w.shiftTypeId) },
            create: { staffId: w.staffId, date: asDate(w.date), shiftTypeId: w.shiftTypeId, source: "imported", updatedBy: a.user.id },
          });
          after = stateOf(row as LiveRow);
        }
        cells.push({ staffId: w.staffId, date: asDate(w.date), before: stateOf(before), after });
      }

      const agreed = new Map<string, { staffId: string; date: string; value: string | null }>();
      if (fileId) {
        for (const e of c.equal) agreed.set(`${e.staffId}|${e.date}`, { staffId: e.staffId, date: e.date, value: e.shiftTypeId });
        for (const w of writes) if (rowByKey.get(w.key)?.class !== "in-file-conflict") agreed.set(w.key, { staffId: w.staffId, date: w.date, value: w.shiftTypeId });
      }
      const placed = writes.filter((w) => w.shiftTypeId !== null).length;
      const run = await tx.mergeRun.create({
        data: {
          fileId, fileLabel: label, userId: a.user.id, userName: a.user.name, fileName: a.fileName.slice(0, 200), fileHash,
          rangeStart: asDate(a.range.start), rangeEnd: asDate(a.range.end), direction: "into-yosched",
          counts: { placed, removed: writes.length - placed, agreed: agreed.size }, applyKey: a.applyKey,
        },
        select: { id: true },
      });
      if (fileId && agreed.size) {
        const prior = new Map<string, { value: string | null; revision: string | null }>(
          (snap.baselines ?? []).map((b) => [`${b.staffId}|${day(b.date)}`, { value: b.value, revision: b.revision ?? null }]),
        );
        const targets = [...agreed.values()];
        await tx.mergeBaseline.deleteMany({ where: { fileId, OR: targets.map((t) => ({ staffId: t.staffId, date: asDate(t.date) })) } });
        await tx.mergeBaseline.createMany({ data: targets.map((t) => ({ fileId: fileId!, staffId: t.staffId, date: asDate(t.date), value: t.value, revision: run.id })) });
        await tx.mergeRunBaseline.createMany({
          data: targets.map((t) => {
            const was = prior.get(`${t.staffId}|${t.date}`);
            return { runId: run.id, staffId: t.staffId, date: asDate(t.date), existed: !!was, before: was?.value ?? null, beforeRevision: was?.revision ?? null, after: t.value, afterRevision: run.id };
          }),
        });
        // Card #648: both sides now agree on these cells, so a rejection remembered there is cleared
        // (a tombstone carrying this run, which Undo restores by compare-and-set).
        await clearRejections(tx, fileId, run.id, targets);
        // A Forget from a page loaded before this merge must now be refused (its version is stale).
        await tx.mergeFile.update({ where: { id: fileId }, data: { updatedAt: new Date() } });
      }
      if (cells.length) await tx.mergeRunCell.createMany({ data: cells.map((x) => ({ runId: run.id, staffId: x.staffId, date: x.date, before: x.before ?? undefined, after: x.after ?? undefined })) });
      await tx.mergeRun.deleteMany({ where: { createdAt: { lt: new Date(Date.now() - a.settings.historyDays * 86_400_000) } } });
      return { ok: true as const, replay: false, runId: run.id, cells: writes.map((w) => ({ staffId: w.staffId, date: w.date })), fileId };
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
