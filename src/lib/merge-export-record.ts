/**
 * Card #611 slice 6b-2b (moved here from the export route by card #1030 S3, so it can be tested on a
 * real database): the record of one export of a named file.
 */
import { prisma } from "./prisma";
import type { Prisma } from "@/generated/prisma/client";
import type { ExportOut, ExportSent } from "./merge-export-run";
import { writeStamp } from "./xlsx-stamp";
import { chunks } from "./merge-keyed";

/** Card #611 slice 6b-2b: one export per download of a named file, with the cells it holds
 *  differently from the upload ("sent, not confirmed"), in its own small write transaction after
 *  the read-only snapshot. A file forgotten meanwhile records nothing; the download still goes. */
/** Card #1029 S3: work that must commit with the record or not at all (the spreadsheet connector's Get list). */
export type RecordHook = (tx: Prisma.TransactionClient, exportId: string) => Promise<void>;

/** Card #1092: a lock taken as the transaction's FIRST statement, before any row lock (so it can't deadlock). */
export type RecordLock = (tx: Prisma.TransactionClient) => Promise<void>;

async function recordRow(sent: ExportSent, range: { start: string; end: string }, fileName: string, keepDays: number, after?: RecordHook, first?: RecordLock): Promise<{ id: string; cells: number } | null> {
  const d = (s: string) => new Date(`${s}T00:00:00Z`);
  try {
    return await prisma.$transaction(async (tx) => {
      if (first) await first(tx);
      // Retention (review #3659): this file's downloads older than "merged files are kept" days go.
      await tx.mergeExport.deleteMany({ where: { fileId: sent.fileId, exportedAt: { lt: new Date(Date.now() - keepDays * 86_400_000) } } });
      const e = await tx.mergeExport.create({
        // Card #1030 S3: a stamped file's record takes the id its stamp carries.
        data: {
          ...(sent.stampId ? { id: sent.stampId, confirmMode: "stamp" } : { confirmMode: "manual" }),
          fileId: sent.fileId, rangeStart: d(range.start), rangeEnd: d(range.end), layout: sent.layout, fileName: fileName.slice(0, 200),
        },
        select: { id: true },
      });
      // Review #7436: a stamped export's snapshot can be a year × the roster: bounded chunks.
      for (const part of chunks(sent.cells)) {
        await tx.mergeExportCell.createMany({ data: part.map((c) => ({ exportId: e.id, staffId: c.staffId, date: d(c.date), value: c.value, baselineRevision: c.baselineRevision })) });
      }
      if (after) await after(tx, e.id);
      return { id: e.id, cells: sent.cells.length };
    }, { timeout: 60_000 });
  } catch (e) {
    if ((e as { code?: string }).code !== "P2003") throw e;
    return null;
  }
}

/** Record a built export (when it names a file) and finish its bytes. Card #1030 S3: a stamped file
 *  whose record could not be made (the file was forgotten meanwhile) leaves WITHOUT its stamp, so
 *  no file ever names a record that does not exist. */
export async function recordExport(r: Extract<ExportOut, { ok: true }>, range: { start: string; end: string }, keepDays: number, after?: RecordHook, first?: RecordLock):
  Promise<{ ok: true; bytes: Uint8Array; recorded: { id: string; cells: number } | null } | { ok: false; error: string }> {
  const recorded = r.sent ? await recordRow(r.sent, range, r.name, keepDays, after, first) : null;
  if (recorded || !r.sent?.stampId) return { ok: true, bytes: r.bytes, recorded };
  const w = writeStamp(r.bytes, null);
  if (!w.ok) return { ok: false, error: "The exported file could not be finished. Export again." };
  return { ok: true, bytes: w.bytes, recorded: null };
}
