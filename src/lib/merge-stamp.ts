/**
 * Card #1030 S3: an imported workbook's YoSched stamp. A file carrying export X's stamp descends from
 * the file X wrote, so X is marked as saved automatically, through the same confirmation as Mark as
 * saved (merge-confirm.ts: locks, claim once, journal, Undo), with the stamp's rule. Every path that
 * compares a known file with YoSched runs this first, before its own snapshot (review, stage, apply,
 * export); read-only and keyless paths never do (file-months, the connector's receipt, the preview).
 * Only the export the file names can be confirmed, and only for the file it was made for.
 */
import { prisma } from "./prisma";
import { confirmExport } from "./merge-confirm";
import type { ReadResult } from "./merge-file-read";

export type StampOutcome =
  | null
  | { state: "unreadable" }
  | { state: "unknown" }
  | { state: "other-file"; fileLabel: string }
  | { state: "manual" }
  | { state: "already"; exportId: string; exportedAt: string }
  | { state: "confirmed"; exportId: string; exportedAt: string; runId: string; agreed: number; skipped: number };

type Read = Extract<ReadResult, { ok: true }>;

export async function settleStamp(read: Read, fileId: string | null, user: { id: string; name: string }): Promise<StampOutcome> {
  const stamp = read.kind === "xlsx" ? read.stamp : null;
  if (stamp === null) return null;
  if (stamp === "unreadable") return { state: "unreadable" };
  const e = await prisma.mergeExport.findUnique({
    where: { id: stamp.exportId },
    select: { id: true, fileId: true, exportedAt: true, confirmedAt: true, confirmMode: true, file: { select: { name: true } } },
  });
  if (!e) return { state: "unknown" };
  if (e.fileId !== fileId) return { state: "other-file", fileLabel: e.file.name };
  const at = e.exportedAt.toISOString();
  if (e.confirmedAt) return { state: "already", exportId: e.id, exportedAt: at };
  if (e.confirmMode !== "stamp") return { state: "manual" };
  const r = await confirmExport(e.id, user, { auto: true });
  if (r.ok) return { state: "confirmed", exportId: e.id, exportedAt: at, runId: r.runId, agreed: r.agreed, skipped: r.skipped.length };
  // Another request confirmed it first, or it changed kind (an Undo) or went (forgotten) meanwhile.
  const now = await prisma.mergeExport.findUnique({ where: { id: e.id }, select: { confirmedAt: true, confirmMode: true } });
  if (!now) return { state: "unknown" };
  if (now.confirmedAt) return { state: "already", exportId: e.id, exportedAt: at };
  return { state: "manual" };
}
