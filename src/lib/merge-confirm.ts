/**
 * Card #611 slice 6b-2b: "Mark as saved" for ONE downloaded merged file (review
 * #3654). Only that download's cells can become agreed values, and each only if nothing moved
 * since the download: the agreed value still carries the revision it had then, and YoSched still
 * holds the value the file holds. Every day of the affected months is locked first; the download
 * is claimed once (a second confirm is refused). The writes are a merge run with the agreed-value
 * journal, so Undo puts them back (and makes the download confirmable again).
 *
 * Card #1030 S3: a STAMPED export (confirmMode "stamp", or "stamp-undone" after an Undo) recorded
 * every person-day its file held, read back from the file itself. Its rule is the stamp's meaning:
 * the agreed value becomes what the file held at export, whatever YoSched did since, so only an
 * agreement made after the export ("agreed-since") is kept; there is no "changed-since" skip.
 * `auto` is the import's own confirmation of the file's stamp: only a "stamp" export, never one
 * whose automatic confirmation was undone.
 */
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "./prisma";
import { DAY_CAP_TX, lockDayCaps } from "./day-cap-db";
import { liveSpan } from "./merge-review-run";
import { monthDays } from "./merge-apply";
import { cellKey, chunks, keyBox, onlyKeys } from "./merge-keyed";

export type ConfirmResult =
  | { ok: true; runId: string; agreed: number; skipped: { staffId: string; date: string; why: "agreed-since" | "changed-since" }[] }
  | { ok: false; status: number; error: string };

const day = (d: Date) => d.toISOString().slice(0, 10);
class Refused extends Error { constructor(public readonly status: number, msg: string) { super(msg); } }

/** `bind` (review #7470, the spreadsheet's confirm): runs in the confirm's transaction right after the claim, with
 *  the export row locked. What it throws rolls the confirm back and is thrown on to the caller. */
export async function confirmExport(exportId: string, user: { id: string; name: string }, opts: { auto?: boolean; bind?: (tx: Prisma.TransactionClient) => Promise<void> } = {}): Promise<ConfirmResult> {
  const head = await prisma.mergeExport.findUnique({ where: { id: exportId }, select: { id: true, confirmedAt: true, confirmMode: true, rangeStart: true, rangeEnd: true } });
  if (!head) return { ok: false, status: 404, error: "That export is no longer recorded (its file may have been forgotten)." };
  if (head.confirmedAt) return { ok: false, status: 409, error: "That export was already marked as saved." };
  if (opts.auto && head.confirmMode !== "stamp") return { ok: false, status: 409, error: "That export is not confirmed by its stamp." };
  const stamped = head.confirmMode !== "manual";
  // A stamped export holds every day of its range; a manual one only the days it wrote.
  const dates = stamped
    ? [day(head.rangeStart), day(head.rangeEnd)]
    : (await prisma.mergeExportCell.findMany({ where: { exportId }, select: { date: true } })).map((c) => day(c.date)).sort();
  const periods = dates.length ? await prisma.payPeriod.findMany({ orderBy: { startDate: "asc" } }) : [];
  const span = dates.length ? liveSpan({ start: dates[0], end: dates[dates.length - 1] }, periods) : null;
  const lock = span ? monthDays(span.start, span.end) : { dates: [] as string[] };

  try {
    return await prisma.$transaction(async (tx) => {
      if (lock.dates.length) await lockDayCaps(tx, lock.dates); // before any read
      // Claim the download once; a second confirm (or one racing this) finds it already claimed.
      // The mode read above is part of the claim: an Undo or another kind of confirm in between refuses this one.
      const { count } = await tx.mergeExport.updateMany({ where: { id: exportId, confirmedAt: null, confirmMode: head.confirmMode }, data: { confirmedAt: new Date() } });
      if (count === 0) throw new Refused(409, "That export was already marked as saved.");
      if (opts.bind) await opts.bind(tx);
      const e = await tx.mergeExport.findUnique({
        where: { id: exportId },
        select: { id: true, fileId: true, fileName: true, rangeStart: true, rangeEnd: true, file: { select: { name: true } }, cells: { select: { staffId: true, date: true, value: true, baselineRevision: true } } },
      });
      if (!e) throw new Refused(404, "That export is no longer recorded.");
      // Review #7436: a stamped export holds up to a year × the roster; one parameter per cell
      // overflows the query, so read the box (its staff × its dates) and keep the exact cells.
      const box = keyBox(e.cells);
      const [baselines, live] = box
        ? await Promise.all([
          tx.mergeBaseline.findMany({ where: { fileId: e.fileId, ...box }, select: { id: true, staffId: true, date: true, value: true, revision: true } }).then((r) => onlyKeys(r, e.cells)),
          // A manual export needs YoSched's values (changed-since); a stamped one never reads them.
          stamped ? Promise.resolve([]) : tx.assignment.findMany({ where: box, select: { staffId: true, date: true, shiftTypeId: true } }).then((r) => onlyKeys(r, e.cells)),
        ])
        : [[], []];
      const base = new Map<string, (typeof baselines)[number]>(baselines.map((b) => [cellKey(b.staffId, b.date), b]));
      const now = new Map<string, string>(live.map((c) => [cellKey(c.staffId, c.date), c.shiftTypeId]));
      const agree: typeof e.cells = [];
      const skipped: { staffId: string; date: string; why: "agreed-since" | "changed-since" }[] = [];
      for (const c of e.cells) {
        const k = cellKey(c.staffId, c.date);
        if ((base.get(k)?.revision ?? null) !== c.baselineRevision) skipped.push({ staffId: c.staffId, date: day(c.date), why: "agreed-since" });
        else if (!stamped && (now.get(k) ?? null) !== c.value) skipped.push({ staffId: c.staffId, date: day(c.date), why: "changed-since" });
        else agree.push(c);
      }
      const run = await tx.mergeRun.create({
        data: {
          fileId: e.fileId, fileLabel: e.file.name, userId: user.id, userName: user.name, fileName: e.fileName, fileHash: "",
          rangeStart: e.rangeStart, rangeEnd: e.rangeEnd, direction: "confirm-export", counts: { agreed: agree.length, skipped: skipped.length },
        },
        select: { id: true },
      });
      if (agree.length) {
        // The agreed values replaced: by their ids (read under the locks above), in bounded chunks.
        const replaced = agree.flatMap((c) => base.get(cellKey(c.staffId, c.date))?.id ?? []);
        for (const ids of chunks(replaced)) await tx.mergeBaseline.deleteMany({ where: { id: { in: ids } } });
        for (const part of chunks(agree)) {
          await tx.mergeBaseline.createMany({ data: part.map((c) => ({ fileId: e.fileId, staffId: c.staffId, date: c.date, value: c.value, revision: run.id })) });
          await tx.mergeRunBaseline.createMany({
            data: part.map((c) => {
              const was = base.get(cellKey(c.staffId, c.date));
              return { runId: run.id, staffId: c.staffId, date: c.date, existed: !!was, before: was?.value ?? null, beforeRevision: was?.revision ?? null, after: c.value, afterRevision: run.id };
            }),
          });
        }
      }
      await tx.mergeExport.update({ where: { id: exportId }, data: { confirmedRunId: run.id } });
      await tx.mergeFile.update({ where: { id: e.fileId }, data: { updatedAt: new Date() } });
      return { ok: true as const, runId: run.id, agreed: agree.length, skipped };
    }, DAY_CAP_TX);
  } catch (err) {
    if (err instanceof Refused) return { ok: false, status: err.status, error: err.message };
    throw err;
  }
}
