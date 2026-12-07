import { randomBytes } from "node:crypto";
import { dirPrisma } from "@/lib/directory/client";
import { dirWrite, type ActorClaims, type DirTx } from "@/lib/directory/dir-write";
import { canManageCompany } from "@/lib/directory/company-admin";
import { COMPANY_DELETED } from "@/lib/directory/deleted-errors";
import { AutoConflictError } from "./auto-service";
import { BackupFileError, MIN_PASSPHRASE, createBackupKey, decodeBackup, encodeAutoBackup, readBackupHeader } from "./format";

// Card #796 S3: a company's own backup key, made, checked, replaced and removed on the company page by the
// company's administrators and the server administrators (canManageCompany). Like the server's key
// (server-auto.ts): a new key waits as "pending" until its key file and passphrase open a test backup locked
// with it; only then does it become the company's key (the old one, if any, locks files until that moment).
// Only the checked key locks anything: a schedule's automatic files (schedule-keys.ts) and, from S4, the
// company's own. The key file is sent once, when it is made, and never kept on the server. The public half
// rides the server's backup (company-backup-part.ts). Removing the key never touches files already made:
// they still open with its key file, or with the server's.

export class CompanyKeyError extends Error {
  constructor(msg: string, readonly status: number) { super(msg); this.name = "CompanyKeyError"; }
}

export type CompanyKeyView = {
  key: { keyId: string; createdAt: string; verifiedAt: string | null } | null;
  pendingKey: { keyId: string; createdAt: string | null } | null;
  /** The server's checked key: every file is locked to it too. */
  serverKey: { keyId: string; createdAt: string } | null;
};

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const p2 = (n: number) => String(n).padStart(2, "0");

/** "YoSched company key 2026-12-07 0123456789abcdef.yosched-key" (a schedule's and the server's say "YoSched key"). */
export function companyKeyFileName(createdAt: Date, keyId: string): string {
  return `YoSched company key ${createdAt.getUTCFullYear()}-${p2(createdAt.getUTCMonth() + 1)}-${p2(createdAt.getUTCDate())} ${keyId}.yosched-key`;
}

/** What the company page shows. The caller has checked the reader manages the company. */
export async function getCompanyKeyView(companyId: string): Promise<CompanyKeyView> {
  const [row, server] = await Promise.all([
    dirPrisma().companyBackupKey.findUnique({ where: { companyId } }),
    dirPrisma().serverBackupSettings.findUnique({ where: { id: "default" }, select: { keyId: true, publicKey: true, keyCreatedAt: true, verifiedAt: true } }),
  ]);
  return {
    key: row?.keyId && row.publicKey && row.keyCreatedAt ? { keyId: row.keyId, createdAt: row.keyCreatedAt.toISOString(), verifiedAt: iso(row.verifiedAt) } : null,
    pendingKey: row?.pendingKeyId && row.pendingPublicKey ? { keyId: row.pendingKeyId, createdAt: iso(row.pendingKeyCreatedAt) } : null,
    serverKey: server?.keyId && server.publicKey && server.verifiedAt
      ? { keyId: server.keyId, createdAt: (server.keyCreatedAt ?? server.verifiedAt).toISOString() } : null,
  };
}

/** One write to a company's backup rows: the directory's locks (the company row FOR UPDATE, then the actor's login,
 *  whose session is rechecked), then the company is rechecked in use and managed by the actor, then the table's lock
 *  (after the companies and logins, as every restore takes it; the restores take the keys before the settings).
 *  Card #796 S4: the company's automatic backup settings are written the same way. */
export function companyBackupWrite<T>(actor: ActorClaims, companyId: string, table: "company_backup_keys" | "company_backup_settings", fn: (tx: DirTx) => Promise<T>): Promise<T> {
  return dirWrite({ actor, logins: [], companies: [companyId] }, async (tx) => {
    const [c] = await tx.$queryRawUnsafe<{ status: string; deletedAt: Date | null }[]>(
      `SELECT "status", "deletedAt" FROM yosched_dir."companies" WHERE "id" = $1`, companyId);
    if (!c || c.status !== "active") throw new CompanyKeyError("Choose a company.", 400);
    if (c.deletedAt) throw new CompanyKeyError(COMPANY_DELETED, 410);
    if (!(await canManageCompany(actor.loginId, companyId, tx))) throw new CompanyKeyError("Forbidden", 403);
    await tx.$executeRawUnsafe(`LOCK TABLE yosched_dir."${table}" IN ROW EXCLUSIVE MODE`);
    return fn(tx);
  });
}
const companyKeyWrite = <T,>(actor: ActorClaims, companyId: string, fn: (tx: DirTx) => Promise<T>) => companyBackupWrite(actor, companyId, "company_backup_keys", fn);

/** Make a new key for the company. It waits to be checked; the current key (if any) keeps working until then. */
export async function createCompanyPendingKey(actor: ActorClaims, companyId: string, passphrase: string): Promise<{ keyFile: Buffer; fileName: string; keyId: string }> {
  if (passphrase.length < MIN_PASSPHRASE) throw new BackupFileError(`The passphrase must be at least ${MIN_PASSPHRASE} characters`);
  const k = await createBackupKey(passphrase); // CPU work, outside the transaction
  const at = new Date(k.createdAt);
  const pending = { pendingPublicKey: k.publicKey, pendingKeyId: k.keyId, pendingKeyCreatedAt: at };
  await companyKeyWrite(actor, companyId, async (tx) => {
    await tx.companyBackupKey.upsert({ where: { companyId }, create: { companyId, ...pending }, update: pending });
  });
  return { keyFile: k.keyFile, fileName: companyKeyFileName(at, k.keyId), keyId: k.keyId };
}

/** Prove the waiting key with its key file and passphrase: a test backup is locked with it in memory and
 *  opened again. Only then does it become the company's key. Automatic backups are not switched here. */
export async function verifyCompanyPendingKey(actor: ActorClaims, companyId: string, keyFile: Buffer, passphrase: string, now = new Date()): Promise<{ keyId: string }> {
  const row = await dirPrisma().companyBackupKey.findUnique({ where: { companyId } });
  if (!row?.pendingPublicKey || !row.pendingKeyId) throw new AutoConflictError("There is no new key waiting to be checked. Reload the page.");
  const createdAt = row.pendingKeyCreatedAt ?? now;
  const key = { publicKey: row.pendingPublicKey, keyId: row.pendingKeyId, keyCreatedAt: createdAt.toISOString() };
  const nonce = randomBytes(16).toString("hex");
  const sealed = await encodeAutoBackup({ challenge: nonce }, key);
  const head = readBackupHeader(sealed);
  if (head.format !== 2 || head.keyId !== key.keyId) throw new Error("internal: challenge header mismatch");
  const opened = (await decodeBackup(sealed, passphrase, { keyFile })) as { challenge?: string };
  if (opened?.challenge !== nonce) throw new BackupFileError("This key file doesn't fit the new key");
  await companyKeyWrite(actor, companyId, async (tx) => {
    const n = await tx.companyBackupKey.updateMany({
      where: { companyId, pendingKeyId: key.keyId, pendingPublicKey: key.publicKey },
      data: { publicKey: key.publicKey, keyId: key.keyId, keyCreatedAt: createdAt, verifiedAt: now, pendingPublicKey: null, pendingKeyId: null, pendingKeyCreatedAt: null },
    });
    if (n.count === 0) throw new AutoConflictError("The new key changed while it was being checked. Reload the page.");
  });
  return { keyId: key.keyId };
}

/** Remove the company's key: new files are locked to the server's key only. keyIdAtLoad is the key the page
 *  showed: a page opened before the key was replaced is refused (409) and reloads. A key waiting to be checked stays. */
export async function removeCompanyKey(actor: ActorClaims, companyId: string, keyIdAtLoad: unknown): Promise<void> {
  if (typeof keyIdAtLoad !== "string" || !/^[0-9a-f]{16}$/.test(keyIdAtLoad)) throw new AutoConflictError("The company's key changed since the page was opened. Reload the page.");
  await companyKeyWrite(actor, companyId, async (tx) => {
    const n = await tx.companyBackupKey.updateMany({
      where: { companyId, keyId: keyIdAtLoad },
      data: { publicKey: null, keyId: null, keyCreatedAt: null, verifiedAt: null },
    });
    if (n.count === 0) throw new AutoConflictError("The company's key changed since the page was opened. Reload the page.");
  });
}
