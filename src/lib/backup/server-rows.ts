import { dirPrisma } from "@/lib/directory/client";
import type { Db } from "./engine";

// Card #753 slice A: the server's backup rows (yosched_dir.server_backup_settings / server_backup_status)
// are made the first time this build reads them, from the first schedule's backup settings as they are
// then (the directory migration runs while the older build, which may still change those, is running).
// No other import: the logins backup (service.ts) and the server job (server-auto.ts) both use it.

/** The columns a server backup's settings share with a schedule's backup_settings. */
export const SEEDED_COLUMNS = ["autoEnabled", "autoTime", "keepDaily", "keepWeekly", "keepMonthly", "keepSafety",
  "publicKey", "keyId", "keyCreatedAt", "verifiedAt", "pendingPublicKey", "pendingKeyId", "pendingKeyCreatedAt"] as const;

export const dirDb = (): Db => ({
  query: <T>(sql: string, ...params: unknown[]) => dirPrisma().$queryRawUnsafe<T[]>(sql, ...params),
  exec: (sql: string, ...params: unknown[]) => dirPrisma().$executeRawUnsafe(sql, ...params),
});

/** Make the server's backup rows if they don't exist yet: from the first schedule's backup settings,
 *  its time zone and its automatic-backup status (when that schedule's tables exist), else the defaults.
 *  Idempotent and safe to run concurrently (ON CONFLICT DO NOTHING). Never inside a REPEATABLE READ
 *  transaction (a concurrent insert would fail it): run it first, on its own or in a READ COMMITTED one. */
export async function ensureServerBackupRows(db: Db = dirDb()): Promise<void> {
  // Once both rows exist, never touch the first schedule's tables again (a lock there must not hold up
  // the server's reads: code review of card #753 slice A, W1).
  const [made] = await db.query<{ n: number }>(`SELECT ((SELECT count(*) FROM yosched_dir."server_backup_settings" WHERE "id" = 'default')
    + (SELECT count(*) FROM yosched_dir."server_backup_status" WHERE "id" = 'default'))::int AS n`);
  if (made?.n === 2) return;
  const [{ b, p, s }] = await db.query<{ b: string | null; p: string | null; s: string | null }>(
    `SELECT to_regclass('public."backup_settings"')::text AS b, to_regclass('public."scheduling_preferences"')::text AS p, to_regclass('public."backup_status"')::text AS s`);
  const zone = p ? `(SELECT sp."timeZone" FROM public."scheduling_preferences" sp ORDER BY sp."id" LIMIT 1)` : `NULL::text`;
  const cols = SEEDED_COLUMNS.map((c) => `"${c}"`).join(", ");
  if (b) {
    await db.exec(`INSERT INTO yosched_dir."server_backup_settings" ("id", ${cols}, "timeZone", "updatedAt")
      SELECT 'default', ${SEEDED_COLUMNS.map((c) => `b."${c}"`).join(", ")}, ${zone}, now() FROM public."backup_settings" b WHERE b."id" = 'default'
      ON CONFLICT ("id") DO NOTHING`);
  }
  await db.exec(`INSERT INTO yosched_dir."server_backup_settings" ("id", "timeZone", "updatedAt") VALUES ('default', ${zone}, now()) ON CONFLICT ("id") DO NOTHING`);
  if (s) {
    await db.exec(`INSERT INTO yosched_dir."server_backup_status" ("id", "lastAutoAttemptAt", "lastAutoSuccessAt", "updatedAt")
      SELECT 'default', st."lastAutoAttemptAt", st."lastAutoSuccessAt", now() FROM public."backup_status" st WHERE st."id" = 'default'
      ON CONFLICT ("id") DO NOTHING`);
  }
  await db.exec(`INSERT INTO yosched_dir."server_backup_status" ("id", "updatedAt") VALUES ('default', now()) ON CONFLICT ("id") DO NOTHING`);
}

