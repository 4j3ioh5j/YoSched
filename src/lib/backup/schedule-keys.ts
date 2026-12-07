import { dirPrisma } from "@/lib/directory/client";
import type { PublicKeyInfo } from "./format";
import { ensureServerBackupRows } from "./server-rows";

// Card #796 S2: the keys a schedule's automatic files are locked to. The server's key (Admin › Server) always,
// and its company's own key once that is verified (card #796 S3 makes it). A key waiting to be checked never
// locks anything. Schedules no longer have keys of their own: the old key columns in backup_settings stay
// readable (an older automatic file opens with its old key file) but lock nothing new.
// Without a verified server key nothing is locked and the job writes no file: it records WAITING_FOR_SERVER_KEY.

export { WAITING_FOR_SERVER_KEY } from "./auto";

export type LockKey = PublicKeyInfo;
export type ScheduleLockKeys = { server: LockKey | null; company: LockKey | null };

type Row = { who: "server" | "company"; publicKey: string; keyId: string; keyCreatedAt: Date };

/** Read when the job runs (under its gate), never cached: a key made, replaced or removed counts at the next run. */
export async function scheduleLockKeys(scheduleId: string): Promise<ScheduleLockKeys> {
  return readLockKeys(`SELECT s."companyId" FROM yosched_dir."schedules" s WHERE s."id" = $1`, scheduleId);
}

/** Card #796 S4: the keys a company's own automatic files are locked to: the same two keys as its schedules'. */
export async function companyLockKeys(companyId: string): Promise<ScheduleLockKeys> {
  return readLockKeys(`SELECT $1::text`, companyId);
}

/** Card #796 S5b: the server's checked key alone (null: every level's automatic backup waits for it). */
export async function serverLockKey(): Promise<LockKey | null> {
  return (await readLockKeys(`SELECT $1::text WHERE false`, "")).server;
}

/** companySql: one parameter ($1), one row naming the company. */
async function readLockKeys(companySql: string, param: string): Promise<ScheduleLockKeys> {
  // A fresh server makes its backup rows the first time they are read (the server's job runs first in each tick).
  await ensureServerBackupRows();
  const rows = await dirPrisma().$queryRawUnsafe<Row[]>(
    `SELECT 'server' AS who, k."publicKey", k."keyId", COALESCE(k."keyCreatedAt", k."verifiedAt") AS "keyCreatedAt"
       FROM yosched_dir."server_backup_settings" k
      WHERE k."id" = 'default' AND k."publicKey" IS NOT NULL AND k."keyId" IS NOT NULL AND k."verifiedAt" IS NOT NULL
     UNION ALL
     SELECT 'company', b."publicKey", b."keyId", b."keyCreatedAt"
       FROM yosched_dir."company_backup_keys" b
      WHERE b."companyId" IN (${companySql}) AND b."publicKey" IS NOT NULL AND b."keyId" IS NOT NULL AND b."verifiedAt" IS NOT NULL`,
    param,
  );
  const of = (who: Row["who"]): LockKey | null => {
    const r = rows.find((x) => x.who === who);
    return r ? { publicKey: r.publicKey, keyId: r.keyId, keyCreatedAt: new Date(r.keyCreatedAt).toISOString() } : null;
  };
  return { server: of("server"), company: of("company") };
}

/** The recipients of a schedule's file: none without the server's key; the server's first; one key once. */
export function lockKeyList(k: ScheduleLockKeys): LockKey[] {
  if (!k.server) return [];
  return k.company && k.company.keyId !== k.server.keyId ? [k.server, k.company] : [k.server];
}
