/**
 * Card #1029 S3: "Get from YoSched", the database parts.
 *
 * A person's one prepared list (connector_writes) is stored in the SAME transaction as its export's record
 * (recordExport's hook), so neither exists without the other. Replacing it (a newer prepare) or letting it expire
 * deletes its export too when the list was never read: no file ever carried that export's stamp. A list that was
 * read keeps its export (the workbook may hold the stamp; it settles on the next Send + import).
 *
 * Lock order, everywhere: the export row, then the list row (a cascade delete from merge_exports takes them in that
 * order: Forget file, export retention, the sweep).
 *
 * Every call to /api/connector/writes and /api/connector/confirm that passed the key check leaves one
 * connector_audit row, refusals included (the promise: an audit of every read). No foreign keys: the record of what
 * left the server outlives the key and a restore; it is bounded per person.
 */
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "./prisma";
import { advisoryXactLock } from "./advisory-lock";
import type { ListRow } from "./connector-writes";
import type { ConnectorSession } from "./connector-auth";

const MINUTE_MS = 60_000;
/** A list that was read may still be confirmed this long after it expired (the macro saves the workbook first). */
export const CONFIRM_GRACE_MS = 30 * MINUTE_MS;
export const AUDIT_KEEP_DAYS = 365;
export const AUDIT_KEEP_PER_PERSON = 2000;
/** The newest audit rows shown for one person in the Connect dialog. */
export const AUDIT_SHOWN = 200;

export const SCOPE_SEND = "send";
export const SCOPE_GET = "send-get";
export type KeyScope = typeof SCOPE_SEND | typeof SCOPE_GET;

export class GetRefused extends Error {
  constructor(public readonly status: number, message: string, public readonly outcome: string) { super(message); }
}

/** The prepare's hook (inside recordExport's transaction): the person's list becomes this export's. */
/** Card #1092: one person's prepares, one at a time. Without it, two prepares with NO list yet both found nothing to
 *  lock, both stored a list, and the earlier export stayed "sent, not confirmed" with no list. Taken first in the
 *  record's transaction (recordExport's `first`), before any row lock; nothing else takes this lock. */
export const GET_LIST_LOCK_NS = "connector-get-list";
export function lockGetList(userId: string) {
  return (tx: Prisma.TransactionClient) => advisoryXactLock(tx, GET_LIST_LOCK_NS, userId);
}

export function storeListHook(a: {
  userId: string; loginId: string; sentSha256: string; fileName: string; stamp: string; rows: ListRow[]; cells: number; now: Date; minutes: number;
}) {
  return async (tx: Prisma.TransactionClient, exportId: string): Promise<void> => {
    const seen = await tx.connectorWrites.findUnique({ where: { userId: a.userId }, select: { exportId: true } });
    // Lock order: the old export, then the list (as a cascade from merge_exports takes them).
    if (seen) await tx.$queryRaw`SELECT id FROM "merge_exports" WHERE id = ${seen.exportId} FOR UPDATE`;
    const locked = await tx.$queryRaw<{ exportId: string; readAt: Date | null }[]>`
      SELECT "exportId", "readAt" FROM "connector_writes" WHERE "userId" = ${a.userId} FOR UPDATE`;
    const old = locked[0] ?? null;
    if ((old?.exportId ?? null) !== (seen?.exportId ?? null)) {
      throw new GetRefused(409, "Another Get was being prepared at the same moment. Try again.", "busy");
    }
    // Never read: no workbook carries its stamp, so its export goes (the list with it, by cascade).
    if (old && !old.readAt) await tx.mergeExport.deleteMany({ where: { id: old.exportId, confirmedAt: null } });
    const data = {
      loginId: a.loginId, exportId, sentSha256: a.sentSha256, fileName: a.fileName.slice(0, 200), stamp: a.stamp,
      rows: a.rows.map((r) => (r.t === "W" ? [r.t, r.sheet, r.ref, r.oldKind, r.oldRaw, r.newKind, r.newText] : [r.t, r.sheet, r.ref, r.oldKind, r.oldRaw])) as Prisma.InputJsonValue,
      cells: a.cells, preparedAt: a.now, expiresAt: new Date(a.now.getTime() + a.minutes * MINUTE_MS), readAt: null,
    };
    await tx.connectorWrites.upsert({ where: { userId: a.userId }, create: { userId: a.userId, ...data }, update: data });
  };
}

/** The stored rows back as list rows. */
export function rowsOf(json: unknown): ListRow[] {
  if (!Array.isArray(json)) throw new Error("internal: a stored Get list that is not a list");
  return json.map((f: string[]) =>
    f[0] === "W"
      ? { t: "W" as const, sheet: f[1], ref: f[2], oldKind: f[3] as "E" | "S" | "N", oldRaw: f[4], newKind: f[5] as "E" | "S", newText: f[6] }
      : { t: "A" as const, sheet: f[1], ref: f[2], oldKind: f[3] as "E" | "S" | "N" | "D", oldRaw: f[4] });
}

/** Lists past their confirm grace go; one that was never read takes its unconfirmed export with it. */
export async function sweepLists(now: Date): Promise<void> {
  const cutoff = new Date(now.getTime() - CONFIRM_GRACE_MS);
  await prisma.$executeRaw`
    DELETE FROM "merge_exports" e USING "connector_writes" w
    WHERE w."exportId" = e.id AND w."readAt" IS NULL AND e."confirmedAt" IS NULL AND w."expiresAt" < ${cutoff}`;
  await prisma.connectorWrites.deleteMany({ where: { expiresAt: { lt: cutoff } } });
}

/** Whether the person holds a key that may Get, now (the prepare's hint). */
export async function hasGetKey(userId: string, loginId: string, now: Date): Promise<boolean> {
  const n = await prisma.connectorKey.count({ where: { userId, loginId, scope: SCOPE_GET, revokedAt: null, expiresAt: { gt: now } } });
  return n > 0;
}

/** One audit row, then the person's rows past the retention go (bounded: one person's rows). A failed write is
 *  an error: the promise is that every read is recorded, so a read that can't be recorded is not served. */
export async function audit(s: ConnectorSession, kind: "get" | "confirm", outcome: string, exportId: string | null, cells: number, now: Date, db: Prisma.TransactionClient = prisma): Promise<void> {
  await db.connectorAudit.create({
    data: { at: now, keyId: s.keyId, keyName: s.keyName.slice(0, 60), userId: s.userId, loginId: s.loginId, userName: s.userName.slice(0, 120), kind, exportId, cells, outcome: outcome.slice(0, 60) },
  });
  await db.connectorAudit.deleteMany({ where: { userId: s.userId, at: { lt: new Date(now.getTime() - AUDIT_KEEP_DAYS * 86_400_000) } } });
  await db.$executeRaw`
    DELETE FROM "connector_audit" WHERE id IN (
      SELECT id FROM "connector_audit" WHERE "userId" = ${s.userId} ORDER BY "at" DESC, id DESC OFFSET ${AUDIT_KEEP_PER_PERSON})`;
}

export type ServedList = { exportId: string; sentSha256: string; stamp: string; fileName: string; rows: ListRow[]; writes: number };

/** GET /api/connector/writes: the person's list, if it may be read now; marks it read and records the read (in one
 *  transaction with the checks, under the list's lock). A refusal throws GetRefused (the route records it). `currentSha` is the person's sent workbook now (null: none). */
export async function readList(s: ConnectorSession, currentSha: string | null, now: Date): Promise<ServedList> {
  return prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<{ loginId: string; exportId: string; sentSha256: string; stamp: string; fileName: string; rows: unknown; cells: number; expiresAt: Date }[]>`
      SELECT "loginId", "exportId", "sentSha256", "stamp", "fileName", "rows", "cells", "expiresAt" FROM "connector_writes" WHERE "userId" = ${s.userId} FOR UPDATE`;
    const w = rows[0];
    if (!w || w.loginId !== s.loginId) throw new GetRefused(404, "Nothing is prepared for your spreadsheet. In YoSched: Export, the original file's layout, Prepare for Get.", "none");
    if (w.expiresAt.getTime() <= now.getTime()) throw new GetRefused(410, "The cells prepared for your spreadsheet have expired. Prepare them again in YoSched.", "expired");
    const e = await tx.mergeExport.findUnique({ where: { id: w.exportId }, select: { confirmedAt: true, confirmMode: true } });
    if (!e) throw new GetRefused(409, "That export is no longer recorded. Prepare it again in YoSched.", "export-gone");
    if (e.confirmedAt) throw new GetRefused(409, "That export was already marked as saved. Prepare it again in YoSched.", "already-saved");
    if (e.confirmMode !== "stamp") throw new GetRefused(409, "That export can't be marked as saved from the spreadsheet any more. Prepare it again in YoSched.", "not-stamp");
    if (currentSha !== w.sentSha256) throw new GetRefused(409, "You sent the workbook again since. Prepare it again in YoSched.", "sent-again");
    await tx.connectorWrites.update({ where: { userId: s.userId }, data: { readAt: now } });
    const list = rowsOf(w.rows);
    // The read and its audit row commit together: a read that can't be recorded is not served.
    await audit(s, "get", "ok", w.exportId, w.cells, now, tx);
    return { exportId: w.exportId, sentSha256: w.sentSha256, stamp: w.stamp, fileName: w.fileName, rows: list, writes: w.cells };
  });
}

type Binding = { loginId: string; exportId: string; readAt: Date | null; expiresAt: Date; cells: number };

/** POST /api/connector/confirm's binding: the person's list holds exactly this export, was read, and is within
 *  its confirm grace. A refusal, or null when it holds. */
function bindingRefusal(w: Binding | null, s: ConnectorSession, exportId: string, now: Date): GetRefused | null {
  if (!w || w.loginId !== s.loginId || w.exportId !== exportId) {
    return new GetRefused(409, "That Get is no longer the one prepared in YoSched. It will be marked as saved the next time you send and import the workbook.", "not-prepared");
  }
  if (!w.readAt) return new GetRefused(409, "That Get was not read by the spreadsheet.", "not-read");
  if (w.expiresAt.getTime() + CONFIRM_GRACE_MS <= now.getTime()) {
    return new GetRefused(410, "That Get expired before it was confirmed. It will be marked as saved the next time you send and import the workbook.", "expired");
  }
  return null;
}

/** The binding checked early, without locks (a refusal answered before the confirm takes its day locks). It is
 *  checked again under the locks by confirmBindingHook, which is the check that counts. */
export async function confirmableList(s: ConnectorSession, exportId: string, now: Date): Promise<{ exportId: string; cells: number }> {
  const w = await prisma.connectorWrites.findUnique({ where: { userId: s.userId }, select: { loginId: true, exportId: true, readAt: true, expiresAt: true, cells: true } });
  const bad = bindingRefusal(w, s, exportId, now);
  if (bad) throw bad;
  return { exportId: w!.exportId, cells: w!.cells };
}

/** Review #7470: the confirm's own transaction, after it claimed the export (the export row is locked: the lock
 *  order of this file, the export, then the list). The list is locked and its binding checked again (a prepare that
 *  replaced it since the early check refuses the confirm and rolls the claim back), then forgotten, and the "ok"
 *  audit row is written: the confirm, the forget and its record commit together or not at all. */
export function confirmBindingHook(s: ConnectorSession, exportId: string, now: Date) {
  return async (tx: Prisma.TransactionClient): Promise<void> => {
    const rows = await tx.$queryRaw<Binding[]>`
      SELECT "loginId", "exportId", "readAt", "expiresAt", "cells" FROM "connector_writes" WHERE "userId" = ${s.userId} FOR UPDATE`;
    const w = rows[0] ?? null;
    const bad = bindingRefusal(w, s, exportId, now);
    if (bad) throw bad;
    await tx.connectorWrites.deleteMany({ where: { userId: s.userId, exportId } });
    await audit(s, "confirm", "ok", exportId, w!.cells, now, tx);
  };
}

export type AuditView = { at: string; keyId: string; keyName: string; kind: string; cells: number; outcome: string };
/** The person's own audit rows (the session's users row and login), newest first: kept whether or not the key
 *  still exists (a restore deletes keys; its reads stay listed). */
export async function auditOf(userId: string, loginId: string): Promise<AuditView[]> {
  const rows = await prisma.connectorAudit.findMany({
    where: { userId, loginId }, orderBy: [{ at: "desc" }, { id: "desc" }], take: AUDIT_SHOWN,
    select: { at: true, keyId: true, keyName: true, kind: true, cells: true, outcome: true },
  });
  return rows.map((r) => ({ ...r, at: r.at.toISOString() }));
}
