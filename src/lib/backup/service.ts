import os from "node:os";
import path from "node:path";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { encrypt, decrypt } from "@/lib/crypto";
import { writeGate, withRestoreFence } from "@/lib/write-gate";
import { inResolvedSchedule, resolveSchedule, runInScheduleId, type ScheduleRef } from "@/lib/schedule-context";
import { decodeBackup, encodeBackup, BackupFileError, MAX_FILE_BYTES } from "./format";
import { planSafetyPrune } from "./auto";
import { cleanPartials, listBackupFolder, removeFiles, writeAtomic } from "./files";
import { freshReadySchedules } from "@/lib/directory/schedules";
import { validatePayload, type BackupPayload } from "./tables";
import { rotateEpoch } from "@/lib/auth-epoch";
import { linkedLogins, reconcileLogins } from "./logins-restore";
import { appliedMigrations, buildPayload, readCatalog, replaceAll, type Db, type SecretCodec } from "./engine";
import { reconcileServerSettingsAfterScheduleRestore } from "./server-settings-restore";

// Card #314: backup and restore, wired to the database. Both hold the write gate EXCLUSIVELY:
// every in-flight request has finished before the first read, and no request runs until the
// restore has committed (src/lib/write-gate.ts).

const TX = { timeout: 120_000, maxWait: 30_000 };
/** The largest file a restore accepts — and so the largest any backup may be (card #315). */
export const MAX_UPLOAD_BYTES = MAX_FILE_BYTES;

/** The folder every schedule's backup folder lives in. */
export function backupRoot(): string {
  return process.env.YOSCHED_BACKUP_DIR || path.join(os.homedir(), "yosched-backups");
}

/** Card #612: the current schedule's backup folder. The first schedule (schema public) keeps the
 *  folder it has always used; every other schedule has its own folder under schedules/. */
export async function backupDir(): Promise<string> {
  return scheduleBackupDir(await resolveSchedule());
}

export function scheduleBackupDir(ref: ScheduleRef): string {
  return ref.schemaName === "public" ? backupRoot() : path.join(backupRoot(), "schedules", ref.id);
}

const secrets: SecretCodec = { reveal: decrypt, protect: encrypt };
type Tx = Prisma.TransactionClient;
const asDb = (tx: Tx): Db => ({
  query: <T>(sql: string, ...params: unknown[]) => tx.$queryRawUnsafe<T[]>(sql, ...params),
  exec: (sql: string, ...params: unknown[]) => tx.$executeRawUnsafe(sql, ...params),
});
const meta = () => ({ appVersion: process.env.YOSCHED_VERSION ?? "", createdAt: new Date().toISOString() });

export async function markBackedUp(db: Db, at: Date): Promise<void> {
  await db.exec(
    `INSERT INTO "backup_status" ("id", "lastBackupAt", "updatedAt") VALUES ('default', $1, now())
     ON CONFLICT ("id") DO UPDATE SET "lastBackupAt" = EXCLUDED."lastBackupAt", "updatedAt" = now()`, at);
}

export const asDbOf = asDb;

async function snapshot(tx: Tx): Promise<BackupPayload> {
  const db = asDb(tx);
  const catalog = await readCatalog(db);
  return buildPayload(db, catalog, await appliedMigrations(db), secrets, meta());
}

/** Everything, from one consistent snapshot, checked as a restore would check it. Hold the gate exclusively. */
export function snapshotPayload(): Promise<BackupPayload> {
  return prisma.$transaction((tx) => snapshot(tx), { ...TX, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
}

/** A backup file of everything, from one consistent snapshot. */
export async function createBackup(passphrase: string): Promise<{ bytes: Buffer; createdAt: Date }> {
  return writeGate.exclusive(async () => {
    const payload = await snapshotPayload();
    const bytes = await encodeBackup(payload, passphrase);
    const createdAt = new Date(payload.createdAt);
    await prisma.$transaction((tx) => markBackedUp(asDb(tx), createdAt));
    return { bytes, createdAt };
  });
}

export type BackupSummary = { createdAt: string; appVersion: string; counts: Record<string, number> };

/** Decode and check a file against this database, changing nothing. */
export async function checkBackup(bytes: Buffer, passphrase: string, keyFile: Buffer | null = null): Promise<BackupSummary> {
  const payload = (await decodeBackup(bytes, passphrase, { keyFile })) as BackupPayload;
  const counts = await prisma.$transaction(async (tx) => {
    const db = asDb(tx);
    return validatePayload(payload, await readCatalog(db), await appliedMigrations(db));
  });
  return { createdAt: String(payload.createdAt), appVersion: String(payload.appVersion ?? ""), counts };
}

export class NotEmptyError extends Error {
  constructor() { super("YoSched already has data, so a first-run restore isn't allowed. Sign in and use Settings › Backup and Restore."); this.name = "NotEmptyError"; }
}

/** Written whole and synced, folder included, before the restore replaces anything (r1). */
async function writeSafetyFile(bytes: Buffer, dir?: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return writeAtomic(dir ?? await backupDir(), `pre-restore-${stamp}.yosched-backup`, bytes);
}

/** Replace everything with the file's contents. "initial" only on an empty install;
 *  "replace" first saves what is there now (encrypted with the same passphrase). */
export async function restoreBackup(bytes: Buffer, passphrase: string, mode: "initial" | "replace", keyFile: Buffer | null = null, decoded?: unknown): Promise<{ counts: Record<string, number>; safetyFile: string | null }> {
  const payload = (decoded ?? (await decodeBackup(bytes, passphrase, { keyFile }))) as BackupPayload; // CPU work, outside the gate
  // Card #612: one schedule for the whole restore, the safety-copy prune after the gate included.
  return inResolvedSchedule(async () => {
  // Card #612 S3a: the restore fence (every schedule and the directory), not just this schedule's
  // gate: reconcileLogins and the server-admins check reach the directory and every schedule.
  const result = await withRestoreFence(() => prisma.$transaction(async (tx) => {
    const db = asDb(tx);
    const catalog = await readCatalog(db);
    const counts = validatePayload(payload, catalog, await appliedMigrations(db));
    let safetyFile: string | null = null;
    const loginsBefore = await linkedLogins(db);
    await replaceAll(db, catalog, payload, secrets, async () => {
      if (mode === "initial") {
        const [row] = await db.query<{ n: number }>(`SELECT ((SELECT count(*) FROM "users") + (SELECT count(*) FROM "staff") + (SELECT count(*) FROM "assignments"))::int AS n`);
        if (row.n > 0) throw new NotEmptyError();
      } else {
        const current = await buildPayload(db, catalog, await appliedMigrations(db), secrets, meta());
        safetyFile = await writeSafetyFile(await encodeBackup(current, passphrase));
      }
    }, () => reconcileLogins(db, loginsBefore, { initial: mode === "initial" }));
    // Card #612 S3a: the server's security settings and the first schedule's copy of them.
    await reconcileServerSettingsAfterScheduleRestore(db, payload);
    // Card #319 / #612 S2: every session of this schedule's logins ended above (their session
    // version moved). First-run setup also starts a new epoch for the whole server; a restore of
    // one schedule leaves the other schedules' sessions alone.
    if (mode === "initial") await rotateEpoch(db);
    await markBackedUp(db, new Date());
    return { counts, safetyFile };
  }, TX));
  if (result.safetyFile) await pruneSafetyFiles(path.basename(result.safetyFile));
  return result;
  });
}

/** Card #315: keep only the newest N safety copies (N from the restored settings). Never fails a restore. */
async function pruneSafetyFiles(made: string, folder?: { dir: string; keep: number }): Promise<void> {
  try {
    const keep = folder ? folder.keep : (await prisma.backupSettings.findUnique({ where: { id: "default" }, select: { keepSafety: true } }))?.keepSafety ?? 10;
    const dir = folder ? folder.dir : await backupDir();
    await removeFiles(dir, planSafetyPrune(await listBackupFolder(dir), keep, made));
  } catch (e) {
    console.error(`[backup] old safety copies couldn't be removed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export async function lastBackupAt(): Promise<Date | null> {
  const row = await prisma.backupStatus.findUnique({ where: { id: "default" } });
  return row?.lastBackupAt ?? null;
}

export { BackupFileError };

// Card #612 S2a r1: the logins backup (src/lib/backup/directory.ts), server administrators only.
// One directory transaction; outside every schedule's write gate (logins are not schedule data).
export async function createDirectoryBackup(passphrase: string): Promise<{ bytes: Buffer; createdAt: Date }> {
  const payload = await directoryPayload();
  return { bytes: await encodeBackup(payload, passphrase), createdAt: new Date(payload.createdAt) };
}

/** The logins folder: the server's automatic backups (card #753: the server's own job, src/lib/backup/server-auto.ts). */
export function directoryBackupDir(): string {
  return path.join(backupRoot(), "directory");
}

/** Every login, read in one directory transaction (src/lib/backup/directory.ts). */
export async function directoryPayload() {
  const { dirPrisma } = await import("@/lib/directory/client");
  const { buildDirectoryPayload, dirMigrations } = await import("./directory");
  const { retryOnceIfDropped } = await import("@/lib/directory/db-errors");
  const { ensureServerBackupRows } = await import("./server-rows");
  await ensureServerBackupRows(); // card #753: before the REPEATABLE READ snapshot (never inside it)
  // Card #719 slice 2b: an erase that commits after this transaction's snapshot drops a schema the snapshot
  // still lists; the whole read runs again once (a new snapshot sees it erased). Never a partial file.
  return retryOnceIfDropped(() => dirPrisma().$transaction(async (tx) => {
    const db: Db = {
      query: <T>(sql: string, ...params: unknown[]) => tx.$queryRawUnsafe<T[]>(sql, ...params),
      exec: (sql: string, ...params: unknown[]) => tx.$executeRawUnsafe(sql, ...params),
    };
    return buildDirectoryPayload(db, await dirMigrations(db), secrets, meta());
  }, { isolationLevel: "RepeatableRead", timeout: 30_000, maxWait: 15_000 }));
}

/** First-run recovery (card #612 S2a r1): the logins backup first, then the schedule's backup.
 *  One decode; the file's own kind says which it is. The logins file is taken only by an empty
 *  directory (restoreDirectoryFirstRun refuses otherwise); the caller checks the schedule is empty. */
/** Card #612 S3a (C1): first-run setup only ever fills the FIRST schedule (schema public), and
 *  only while it is the server's one ready schedule. null: first-run setup is closed. */
export async function firstRunSchedule(): Promise<{ id: string; schemaName: string } | null> {
  // A fresh read (not the 5-second cache): a second schedule that just became ready closes it at once.
  const { listSchedules } = await import("@/lib/directory/schedules");
  const ready = (await listSchedules({ fresh: true })).filter((r) => r.status === "ready");
  return ready.length === 1 && ready[0].schemaName === "public" ? { id: ready[0].id, schemaName: "public" } : null;
}

/** Run fn in the first-run schedule while first-run setup is open: that schedule has no users,
 *  staff or assignments. Otherwise null (the route answers 404). The restores re-check under
 *  their locks (restoreBackup "initial"; restoreDirectoryFirstRun: an empty directory). */
export async function inFirstRunSchedule<T>(fn: () => Promise<T>): Promise<T | null> {
  const target = await firstRunSchedule();
  if (!target) return null;
  return runInScheduleId(target.id, async () => {
    const [row] = await prisma.$queryRawUnsafe<{ n: number }[]>(
      `SELECT ((SELECT count(*) FROM "users") + (SELECT count(*) FROM "staff") + (SELECT count(*) FROM "assignments"))::int AS n`);
    return row.n === 0 ? fn() : null;
  });
}

export async function restoreFirstRun(bytes: Buffer, passphrase: string, keyFile: Buffer | null): Promise<{ kind: "directory" | "schedule"; counts: Record<string, number> }> {
  const decoded = await decodeBackup(bytes, passphrase, { keyFile });
  if (!decoded || typeof decoded !== "object" || (decoded as { kind?: unknown }).kind !== "directory") {
    const { counts } = await restoreBackup(bytes, passphrase, "initial", keyFile, decoded);
    return { kind: "schedule", counts };
  }
  const { dirPrisma } = await import("@/lib/directory/client");
  const { validateDirectoryPayload, restoreDirectoryFirstRun, dirMigrations } = await import("./directory");
  const { forgetScheduleList } = await import("@/lib/directory/schedules");
  const counts = await withRestoreFence(async () => {
    try {
      return await dirPrisma().$transaction(async (tx) => {
        const db: Db = {
          query: <T>(sql: string, ...params: unknown[]) => tx.$queryRawUnsafe<T[]>(sql, ...params),
          exec: (sql: string, ...params: unknown[]) => tx.$executeRawUnsafe(sql, ...params),
        };
        const payload = validateDirectoryPayload(decoded, await dirMigrations(db));
        return restoreDirectoryFirstRun(db, payload, secrets);
      }, { timeout: 60_000, maxWait: 15_000 });
    } finally { forgetScheduleList(); } // card #683: before the fence opens
  });
  return { kind: "directory", counts };
}

/** Card #612 S2c: a signed-in server administrator replaces every login, and the links of the
 *  schedules the file covers, from a logins backup (src/lib/backup/directory-restore.ts). Runs
 *  inside the restore fence (S3a: the directory gate and every ready schedule's gate), since it
 *  rewrites links in each one's users table and sign-in itself runs under the directory gate. The current state is saved first, as
 *  pre-restore-<time> in the logins folder; restoring that file undoes this. */
export async function restoreDirectory(bytes: Buffer, passphrase: string, keyFile: Buffer | null, actor: import("@/lib/directory/dir-write").ActorClaims) {
  const decoded = await decodeBackup(bytes, passphrase, { keyFile }); // CPU work, outside the gates
  if (!decoded || typeof decoded !== "object" || (decoded as { kind?: unknown }).kind !== "directory") {
    throw new BackupFileError("This is a schedule backup, not a logins backup. Restore it under the schedule's own backup.");
  }
  const { dirPrisma } = await import("@/lib/directory/client");
  const { replaceDirectory } = await import("./directory-restore");
  const { isServerAdminGuardViolation } = await import("@/lib/directory/logins");
  const { BackupConflictError } = await import("./format");
  const { NO_USABLE_ADMIN } = await import("./directory-restore");
  const dir = directoryBackupDir();
  const run = async (ids: string[]) => {
    try {
      return await dirPrisma().$transaction(async (tx) => {
        const db: Db = {
          query: <T>(sql: string, ...params: unknown[]) => tx.$queryRawUnsafe<T[]>(sql, ...params),
          exec: (sql: string, ...params: unknown[]) => tx.$executeRawUnsafe(sql, ...params),
        };
        return replaceDirectory(db, decoded as never, secrets, {
          gatedIds: new Set(ids), actor, meta: meta(),
          writeSafety: async (current) => path.basename(await writeSafetyFile(await encodeBackup(current, passphrase), dir)),
        });
      }, TX);
    } catch (e) {
      // The deferred checks run again at commit (the same rule): the same refusal.
      if (!(e instanceof BackupFileError) && isServerAdminGuardViolation(e)) throw new BackupConflictError(NO_USABLE_ADMIN);
      throw e;
    }
  };
  // Card #612 S3a: the restore fence holds the directory gate and every ready schedule's gate.
  // Card #683: the schedule list is forgotten after the commit and before the fence opens, so no
  // request let in after the restore resolves an address the restore changed.
  const { forgetScheduleList } = await import("@/lib/directory/schedules");
  const result = await withRestoreFence(async () => {
    try { return await run((await freshReadySchedules()).map((s) => s.id).sort()); } finally { forgetScheduleList(); }
  });
  // Card #753: the logins folder keeps as many safety copies as the server's own backup settings say.
  const keep = await dirPrisma().$queryRawUnsafe<{ k: number }[]>(`SELECT "keepSafety" AS k FROM yosched_dir."server_backup_settings" WHERE "id" = 'default'`)
    .then((r) => r[0]?.k ?? 10, () => 10);
  await pruneSafetyFiles(result.safetyFile, { dir, keep });
  await cleanPartials(dir).catch(() => {});
  return result;
}
