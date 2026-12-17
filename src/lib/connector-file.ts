/**
 * Card #1029 S2: "Send to YoSched". A person's desktop spreadsheet macro sends a copy of the open workbook
 * (POST /api/connector/file, a connector key); their Merge with a file dialog then offers it
 * (GET /api/schedule/merge/sent-file, the sign-in cookie) and loads it exactly as a file chosen by hand.
 *
 * One row per person (connector_files, keyed by the users row). It is read ONLY by the login that sent it
 * (review #7364): a users row keeps its id when an admin resets it and attaches another login, so every read
 * joins the sending key and requires the key's own users row AND its issuing login (connector_keys.loginId,
 * never updated) to be the session's, and the key not revoked. Kept for connectorFileHours; every send and
 * every read sweeps rows that are expired or whose binding no longer holds.
 */
import { createHash } from "crypto";
import { prisma } from "./prisma";

export { XLSX_TYPE } from "./sent-file-client";
/** The macro sends the workbook's name here, percent-encoded UTF-8 (a header carries bytes, not text). */
export const SENT_NAME_HEADER = "x-yosched-file-name";
export const NAME_MAX_CHARS = 120;
const HOUR_MS = 3_600_000;

/** The stored name: the macro's name (percent-decoded; bad encoding → none), its last path part, without
 *  control, direction or reserved characters, at most 120 characters, always ending in .xlsx (the macro
 *  sends an .xlsx whatever the workbook was). Nothing usable → "workbook.xlsx". */
export function sentFileName(raw: string | null): string {
  let s = "";
  if (raw) {
    try { s = decodeURIComponent(raw); } catch { s = ""; }
  }
  s = s.split(/[\\/]/).pop() ?? "";
  s = s.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩:*?"<>|]/g, "");
  s = s.trim().replace(/\.[A-Za-z0-9]{1,5}$/, "");
  s = [...s].slice(0, NAME_MAX_CHARS).join("");
  s = s.replace(/^[.\s]+|[.\s]+$/g, "");
  return `${s || "workbook"}.xlsx`;
}

export const sha256Hex = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const cutoffOf = (hours: number, now: Date) => new Date(now.getTime() - hours * HOUR_MS);
export const expiresAtOf = (sentAt: Date, hours: number) => new Date(sentAt.getTime() + hours * HOUR_MS);

/** Deletes this schedule's sent workbooks that are past their hours, whose key is revoked, or whose users
 *  row is no longer linked to the login that sent it (or never was its key's row). At most one row per
 *  users row. Returns how many went. */
export async function sweepSentFiles(hours: number, now: Date): Promise<number> {
  const cutoff = cutoffOf(hours, now);
  return prisma.$executeRaw`
    DELETE FROM "connector_files" f
    USING "connector_keys" k, "users" u
    WHERE k.id = f."keyId" AND u.id = f."userId"
      AND (f."sentAt" < ${cutoff} OR k."revokedAt" IS NOT NULL OR k."userId" <> f."userId"
           OR u."loginId" IS DISTINCT FROM k."loginId")`;
}

export type SentFileMeta = { name: string; size: number; sha256: string; sentAt: Date; expiresAt: Date };

/** The person's own sent workbook, or null: only while it is within its hours, its key is not revoked,
 *  and the key's users row and issuing login are the asker's (review #7364). Meta and bytes come from this
 *  one query, so they can never disagree about whose file it is. */
export async function findOwnSentFile(
  who: { userId: string; loginId: string }, hours: number, now: Date, withBytes: boolean,
): Promise<(SentFileMeta & { bytes?: Uint8Array }) | null> {
  const row = await prisma.connectorFile.findFirst({
    where: {
      userId: who.userId,
      sentAt: { gte: cutoffOf(hours, now) },
      key: { userId: who.userId, loginId: who.loginId, revokedAt: null },
    },
    select: { fileName: true, size: true, sha256: true, sentAt: true, bytes: withBytes },
  });
  if (!row) return null;
  const meta: SentFileMeta = { name: row.fileName, size: row.size, sha256: row.sha256, sentAt: row.sentAt, expiresAt: expiresAtOf(row.sentAt, hours) };
  return withBytes ? { ...meta, bytes: new Uint8Array(row.bytes as Uint8Array) } : meta;
}

/** One statement: the person's row becomes this send (a concurrent send leaves one whole row). */
export async function storeSentFile(a: { userId: string; keyId: string; name: string; bytes: Uint8Array; sha256: string; sentAt: Date }): Promise<void> {
  const data = { keyId: a.keyId, fileName: a.name, bytes: a.bytes as Uint8Array<ArrayBuffer>, size: a.bytes.length, sha256: a.sha256, sentAt: a.sentAt };
  await prisma.connectorFile.upsert({ where: { userId: a.userId }, create: { userId: a.userId, ...data }, update: data });
}
