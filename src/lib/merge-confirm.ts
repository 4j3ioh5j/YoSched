/**
 * Card #611 slice 6b-2b: "Mark as saved to SharePoint" for ONE downloaded merged file (review
 * #3654). Only that download's cells can become agreed values, and each only if nothing moved
 * since the download: the agreed value still carries the revision it had then, and YoSched still
 * holds the value the file holds. Every day of the affected months is locked first; the download
 * is claimed once (a second confirm is refused). The writes are a merge run with the agreed-value
 * journal, so Undo puts them back (and makes the download confirmable again).
 */
import { prisma } from "./prisma";
import { DAY_CAP_TX, lockDayCaps } from "./day-cap-db";
import { liveSpan } from "./merge-review-run";
import { monthDays } from "./merge-apply";

export type ConfirmResult =
  | { ok: true; runId: string; agreed: number; skipped: { staffId: string; date: string; why: "agreed-since" | "changed-since" }[] }
  | { ok: false; status: number; error: string };

const day = (d: Date) => d.toISOString().slice(0, 10);
class Refused extends Error { constructor(public readonly status: number, msg: string) { super(msg); } }

export async function confirmExport(exportId: string, user: { id: string; name: string }): Promise<ConfirmResult> {
  const head = await prisma.mergeExport.findUnique({ where: { id: exportId }, select: { id: true, confirmedAt: true, cells: { select: { date: true } } } });
  if (!head) return { ok: false, status: 404, error: "That download is no longer recorded (its file may have been forgotten)." };
  if (head.confirmedAt) return { ok: false, status: 409, error: "That download was already marked as saved." };
  const dates = head.cells.map((c) => day(c.date)).sort();
  const periods = dates.length ? await prisma.payPeriod.findMany({ orderBy: { startDate: "asc" } }) : [];
  const span = dates.length ? liveSpan({ start: dates[0], end: dates[dates.length - 1] }, periods) : null;
  const lock = span ? monthDays(span.start, span.end) : { dates: [] as string[] };

  try {
    return await prisma.$transaction(async (tx) => {
      if (lock.dates.length) await lockDayCaps(tx, lock.dates); // before any read
      // Claim the download once; a second confirm (or one racing this) finds it already claimed.
      const { count } = await tx.mergeExport.updateMany({ where: { id: exportId, confirmedAt: null }, data: { confirmedAt: new Date() } });
      if (count === 0) throw new Refused(409, "That download was already marked as saved.");
      const e = await tx.mergeExport.findUnique({
        where: { id: exportId },
        select: { id: true, fileId: true, fileName: true, rangeStart: true, rangeEnd: true, file: { select: { name: true } }, cells: { select: { staffId: true, date: true, value: true, baselineRevision: true } } },
      });
      if (!e) throw new Refused(404, "That download is no longer recorded.");
      const where = e.cells.map((c) => ({ staffId: c.staffId, date: c.date }));
      const [baselines, live] = where.length
        ? await Promise.all([
          tx.mergeBaseline.findMany({ where: { fileId: e.fileId, OR: where }, select: { staffId: true, date: true, value: true, revision: true } }),
          tx.assignment.findMany({ where: { OR: where }, select: { staffId: true, date: true, shiftTypeId: true } }),
        ])
        : [[], []];
      const base = new Map<string, (typeof baselines)[number]>(baselines.map((b) => [`${b.staffId}|${day(b.date)}`, b]));
      const now = new Map<string, string>(live.map((c) => [`${c.staffId}|${day(c.date)}`, c.shiftTypeId]));
      const agree: typeof e.cells = [];
      const skipped: { staffId: string; date: string; why: "agreed-since" | "changed-since" }[] = [];
      for (const c of e.cells) {
        const k = `${c.staffId}|${day(c.date)}`;
        if ((base.get(k)?.revision ?? null) !== c.baselineRevision) skipped.push({ staffId: c.staffId, date: day(c.date), why: "agreed-since" });
        else if ((now.get(k) ?? null) !== c.value) skipped.push({ staffId: c.staffId, date: day(c.date), why: "changed-since" });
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
        const keys = agree.map((c) => ({ staffId: c.staffId, date: c.date }));
        await tx.mergeBaseline.deleteMany({ where: { fileId: e.fileId, OR: keys } });
        await tx.mergeBaseline.createMany({ data: agree.map((c) => ({ fileId: e.fileId, staffId: c.staffId, date: c.date, value: c.value, revision: run.id })) });
        await tx.mergeRunBaseline.createMany({
          data: agree.map((c) => {
            const was = base.get(`${c.staffId}|${day(c.date)}`);
            return { runId: run.id, staffId: c.staffId, date: c.date, existed: !!was, before: was?.value ?? null, beforeRevision: was?.revision ?? null, after: c.value, afterRevision: run.id };
          }),
        });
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
