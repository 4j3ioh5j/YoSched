import path from "node:path";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { encrypt, decrypt } from "@/lib/crypto";
import { writeGate, withRestoreFence, whileMoving } from "@/lib/write-gate";
import { inResolvedSchedule, resolveSchedule, runInScheduleId, type ScheduleRef } from "@/lib/schedule-context";
import { decodeBackup, encodeBackup, BackupConflictError, BackupFileError, MAX_FILE_BYTES } from "./format";
import { FIRST_RUN_LOCK_SQL, SETUP_DONE_SQL } from "@/lib/directory/provision-lock";
import { backupRoot } from "./root";
import { SCHEDULE_ZONE_SQL, SERVER_TIME_SQL, inheritedAutoTime, planSafetyPrune } from "./auto";
import { cleanPartials, listBackupFolder, removeFiles, writeAtomic } from "./files";
import { freshReadySchedules } from "@/lib/directory/schedules";
import { SERVER_BACKUP_KIND, validatePayload, type BackupPayload } from "./tables";
import { rotateEpoch } from "@/lib/auth-epoch";
import { linkedLogins, reconcileLogins } from "./logins-restore";
import { appliedMigrations, buildPayload, readCatalog, replaceAll, type Db, type SecretCodec } from "./engine";
import { carriesOldSignInRules, reconcileServerSettingsAfterScheduleRestore } from "./server-settings-restore";

// Card #314: backup and restore, wired to the database. Both hold the write gate EXCLUSIVELY:
// every in-flight request has finished before the first read, and no request runs until the
// restore has committed (src/lib/write-gate.ts).

const TX = { timeout: 120_000, maxWait: 30_000 };
/** The largest file a restore accepts — and so the largest any backup may be (card #315). */
export const MAX_UPLOAD_BYTES = MAX_FILE_BYTES;

export { backupRoot };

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
    // Card #613 3a: backups keep running while the company is moving, and record their mark.
    await whileMoving("backup marks", () => prisma.$transaction((tx) => markBackedUp(asDb(tx), createdAt)));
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
  constructor(message = "YoSched already has data, so a first-run restore isn't allowed. Sign in and use Settings › Backup and Restore.") { super(message); this.name = "NotEmptyError"; }
}

/** Card #753 E2: "Fill every rebuilt schedule" skips a schedule that is not as a rebuild left it. */
export class HasDataError extends Error {
  constructor() { super("it has data here (staff or shifts, or it was restored or backed up here): use One schedule to replace it"); this.name = "HasDataError"; }
}

/** Card #778: a first-run schedule upload admitted while setup was open, whose restore reaches the database after
 *  a server file closed setup (setupDoneAt): refused under the first-run lock (409, as NotEmptyError). */
export class FirstRunClosedError extends NotEmptyError {
  constructor() { super("Setup is already finished on this server: sign in and restore this schedule on Admin › Server."); this.name = "FirstRunClosedError"; }
}

/** Written whole and synced, folder included, before the restore replaces anything (r1). */
async function writeSafetyFile(bytes: Buffer, dir?: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return writeAtomic(dir ?? await backupDir(), `pre-restore-${stamp}.yosched-backup`, bytes);
}

type AutoSwitch = { autoEnabled: boolean; autoChosenAt: Date | null };
const autoSwitchRow = async (db: Db): Promise<AutoSwitch | null> =>
  (await db.query<AutoSwitch>(`SELECT "autoEnabled", "autoChosenAt" FROM "backup_settings" WHERE "id" = 'default'`))[0] ?? null;

/** Card #796 S5: put the automatic backup's switch back as it was before the restore (no row then = on, nobody's
 *  choice), writing only when the file changed it, so a restore that leaves the switch alone changes nothing else. */
async function keepAutoSwitch(db: Db, before: AutoSwitch | null): Promise<void> {
  const after = await autoSwitchRow(db);
  const want = before ?? { autoEnabled: true, autoChosenAt: null };
  const same = (a: AutoSwitch) => a.autoEnabled === want.autoEnabled && (a.autoChosenAt?.getTime() ?? null) === (want.autoChosenAt?.getTime() ?? null);
  if (after ? same(after) : before === null) return;
  // Card #796 S5b (review #5336): a row made here (the file had none) starts at the server's moment, as the file's
  // schedule ran; a row the file has keeps the file's time (ON CONFLICT changes only the switch).
  const server = (await db.query<{ autoTime: string; timeZone: string | null }>(SERVER_TIME_SQL))[0];
  const zone = (await db.query<{ timeZone: string | null }>(SCHEDULE_ZONE_SQL))[0]?.timeZone ?? null;
  await db.exec(`INSERT INTO "backup_settings" ("id", "autoEnabled", "autoChosenAt", "autoTime", "updatedAt") VALUES ('default', $1, $2, $3, now())
    ON CONFLICT ("id") DO UPDATE SET "autoEnabled" = EXCLUDED."autoEnabled", "autoChosenAt" = EXCLUDED."autoChosenAt"`,
    want.autoEnabled, want.autoChosenAt, inheritedAutoTime(server, zone, new Date()));
}

/** Replace everything with the file's contents. "initial" only on an empty install;
 *  "replace" first saves what is there now (encrypted with the same passphrase). */
export async function restoreBackup(bytes: Buffer, passphrase: string, mode: "initial" | "replace", keyFile: Buffer | null = null, decoded?: unknown,
  // Card #753 E2: "fill" (replace) refuses a schedule holding staff or shifts (HasDataError, nothing written);
  // safety: false only inside a whole-server run, whose server safety copy holds this schedule's data.
  opts: {
    requireNoData?: boolean; safety?: boolean;
    // Card #753 F (PLAN r2): only a Server Admin's restore changes the server's sign-in rules (an old file's).
    // Absent: skipped (fail closed). true: the caller is a Server Admin, checked under the fence. { loginId }:
    // that login's Server Admin flag, read inside this transaction.
    serverSettings?: true | { loginId: string };
    // Card #753 F (PLAN r2): run right after the first-run lock, before anything is read or written.
    recheck?: (db: Db) => Promise<void>;
  } = {}): Promise<{ counts: Record<string, number>; safetyFile: string | null; signInRulesSkipped: boolean }> {
  const payload = (decoded ?? (await decodeBackup(bytes, passphrase, { keyFile }))) as BackupPayload; // CPU work, outside the gate
  // Card #612: one schedule for the whole restore, the safety-copy prune after the gate included.
  return inResolvedSchedule(async () => {
  // Card #612 S3a: the restore fence (every schedule and the directory), not just this schedule's
  // gate: reconcileLogins and the server-admins check reach the directory and every schedule.
  const result = await withRestoreFence(() => prisma.$transaction(async (tx) => {
    const db = asDb(tx);
    // Card #753 slice C (card #760): every schedule restore holds the first-run lock, taken before any table
    // lock, until it commits. A first-run restore: no schedule becomes ready while this one is half filled.
    // Any restore: the ready flip, rebuild Tx1 and a company import count the one ready schedule's tables
    // AFTER the directory's schedules lock, and this restore locks those tables before it reaches the
    // directory; the shared lock taken first by both keeps the two from waiting on each other.
    await db.exec(FIRST_RUN_LOCK_SQL); // exec: a void result fails through $queryRaw
    await opts.recheck?.(db); // after the first-run lock (the documented order), before the users/groups reads
    // Card #778: setup closed (a server file at step 1) after this upload was admitted: refused before any write.
    if (mode === "initial" && (await db.query<{ done: boolean }>(SETUP_DONE_SQL))[0]?.done === true) throw new FirstRunClosedError();
    const catalog = await readCatalog(db);
    const counts = validatePayload(payload, catalog, await appliedMigrations(db));
    let safetyFile: string | null = null;
    const loginsBefore = await linkedLogins(db);
    // Card #796 S5 (review #5286 NOTE, decision #116): the automatic backup's switch as it is now, kept below
    // unless a server administrator restores (no row = on, nobody's choice).
    const autoBefore = await autoSwitchRow(db);
    await replaceAll(db, catalog, payload, secrets, async () => {
      if (mode === "initial") {
        const [row] = await db.query<{ n: number }>(`SELECT ((SELECT count(*) FROM "users") + (SELECT count(*) FROM "staff") + (SELECT count(*) FROM "assignments"))::int AS n`);
        if (row.n > 0) throw new NotEmptyError();
      } else {
        if (opts.requireNoData) {
          // Not filled yet: no staff, no shifts, and never restored or downloaded here (backup_status is never in
          // a file; a restore and a download write it). A schedule just rebuilt has none of these.
          const [row] = await db.query<{ n: number; marked: boolean }>(`SELECT ((SELECT count(*) FROM "staff") + (SELECT count(*) FROM "assignments"))::int AS n,
            EXISTS (SELECT 1 FROM "backup_status" WHERE "lastBackupAt" IS NOT NULL) AS marked`);
          if (row.n > 0 || row.marked) throw new HasDataError();
        }
        if (opts.safety !== false) {
          const current = await buildPayload(db, catalog, await appliedMigrations(db), secrets, meta());
          safetyFile = await writeSafetyFile(await encodeBackup(current, passphrase));
        }
      }
    }, () => reconcileLogins(db, loginsBefore, { initial: mode === "initial" }));
    // Card #612 S3a: the server's security settings (an old file's, never weaker). Card #753 F: a Server Admin's only.
    const by = opts.serverSettings;
    const serverAdmin = by === true || (by !== undefined && (await db.query<{ sa: boolean }>(
      `SELECT "isServerAdmin" AS sa FROM yosched_dir."logins" WHERE "id" = $1`, by.loginId))[0]?.sa === true);
    if (serverAdmin) await reconcileServerSettingsAfterScheduleRestore(db, payload);
    // Card #796 S5: only a server administrator switches automatic backups off, so a file never does it for anyone else.
    else await keepAutoSwitch(db, autoBefore);
    const signInRulesSkipped = !serverAdmin && carriesOldSignInRules(payload);
    // Card #319 / #612 S2: every session of this schedule's logins ended above (their session
    // version moved). First-run setup also starts a new epoch for the whole server; a restore of
    // one schedule leaves the other schedules' sessions alone.
    if (mode === "initial") await rotateEpoch(db);
    await markBackedUp(db, new Date());
    return { counts, safetyFile, signInRulesSkipped };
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
  return (await directorySnapshot(async () => null)).payload;
}

/** Card #753 E1: the logins backup and `extra`, read in the SAME directory transaction (one snapshot). */
export async function directorySnapshot<T>(extra: (db: Db) => Promise<T>) {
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
    const payload = await buildDirectoryPayload(db, await dirMigrations(db), secrets, meta());
    return { payload, extra: await extra(db) };
  }, { isolationLevel: "RepeatableRead", timeout: 30_000, maxWait: 15_000 }));
}

/** Card #753 E1: a server file at first-run step 2 (logins are here already). */
export const SERVER_FILE_AT_STEP_2 = "This is a server backup. Its sign-ins are restored already: sign in, then restore its schedules on Admin › Server (Restore one schedule; the first schedule first, then rebuild the rest).";

/** Card #753 E1: a decoded server file, checked whole against this server's directory, and its directory part. */
export async function serverFileDirectoryPart(decoded: unknown): Promise<unknown> {
  const { dirPrisma } = await import("@/lib/directory/client");
  const { dirMigrations } = await import("./directory");
  const { validateServerBackup } = await import("./server-backup");
  const db: Db = {
    query: <T>(sql: string, ...params: unknown[]) => dirPrisma().$queryRawUnsafe<T[]>(sql, ...params),
    exec: (sql: string, ...params: unknown[]) => dirPrisma().$executeRawUnsafe(sql, ...params),
  };
  return validateServerBackup(decoded, await dirMigrations(db)).directory;
}

/** Card #753 slice C: a schedule backup during first-run setup, when no schedule is empty and alone. */
export class FirstRunNoScheduleError extends BackupConflictError {
  constructor() { super("This server has no empty schedule for a schedule backup. Restore the logins backup first, sign in, then add or rebuild the schedules."); this.name = "FirstRunNoScheduleError"; }
}

/** The schedule first-run setup fills, when there is one: the server's one ready (not deleted) schedule,
 *  when it has no users, staff or assignments, wherever its data lives (card #753 slice C). */
export type FirstRunTarget = { id: string; schemaName: string } | null;

/** First-run setup (card #753 slice C, re-keyed): step 1, the logins backup, is open while the directory
 *  has no login (with any number of schedules, none included); step 2, a schedule backup, while setup was not finished by a server file at step 1 and exactly
 *  one schedule is ready and empty. Runs fn with the step-2 target (in that schedule) or null; returns null
 *  when setup is closed (the route answers 404). The restores re-check under their locks (restoreBackup
 *  "initial": the first-run lock and an empty schedule; restoreDirectoryFirstRun: no login). */
export async function inFirstRun<T>(fn: (target: FirstRunTarget) => Promise<T>): Promise<T | null> {
  // Fresh reads (not the 5-second cache): a second schedule that just became ready closes step 2 at once.
  const { listSchedules } = await import("@/lib/directory/schedules");
  const { dirPrisma } = await import("@/lib/directory/client");
  const ready = (await listSchedules({ fresh: true })).filter((r) => r.status === "ready" && !r.deleted);
  const [{ n: logins, done }] = await dirPrisma().$queryRawUnsafe<{ n: number; done: boolean | null }[]>(
    `SELECT (SELECT count(*)::int FROM yosched_dir."logins") AS n, (SELECT "setupDoneAt" IS NOT NULL FROM yosched_dir."server_settings" WHERE "id" = 'default') AS done`);
  // Card #753 E1 (review r1): a server file finished setup at step 1 (written in the same transaction as its
  // logins): no schedule step follows.
  if (logins > 0 && done === true) return null;
  let target: FirstRunTarget = null;
  if (ready.length === 1) {
    const one = ready[0];
    const empty = await runInScheduleId(one.id, async () => {
      const [row] = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT ((SELECT count(*) FROM "users") + (SELECT count(*) FROM "staff") + (SELECT count(*) FROM "assignments"))::int AS n`);
      return row.n === 0;
    });
    if (empty) target = { id: one.id, schemaName: one.schemaName };
  }
  if (logins > 0 && !target) return null;
  return target ? runInScheduleId(target.id, () => fn(target)) : fn(null);
}

/** First-run recovery (card #612 S2a r1): the logins backup first, then the schedule's backup.
 *  One decode; the file's own kind says which it is. The logins file is taken only by an empty
 *  directory (restoreDirectoryFirstRun refuses otherwise); a schedule file only with a target (the
 *  caller runs this inside it; restoreBackup "initial" rechecks it is empty under the first-run lock). */
export async function restoreFirstRun(bytes: Buffer, passphrase: string, keyFile: Buffer | null, target: FirstRunTarget = null, decodedIn?: unknown,
  hooks: import("./server-restore").RunHooks = {}): Promise<{ kind: "directory" | "schedule"; counts: Record<string, number>; serverFile?: boolean; made?: string[]; filled?: string[] }> {
  let decoded = decodedIn ?? await decodeBackup(bytes, passphrase, { keyFile });
  const whole = decoded; // card #753 E2: a server file's whole contents, for the one-step first run
  const serverFile = !!decoded && typeof decoded === "object" && (decoded as { kind?: unknown }).kind === SERVER_BACKUP_KIND;
  // Card #753 E1: a server file opens step 1 with its directory part (the logins backup inside it). At step 2
  // (logins here already) it is refused: its schedules restore on Admin › Server after sign-in.
  if (decoded && typeof decoded === "object" && (decoded as { kind?: unknown }).kind === SERVER_BACKUP_KIND) {
    const { dirPrisma } = await import("@/lib/directory/client");
    const [{ n }] = await dirPrisma().$queryRawUnsafe<{ n: number }[]>(`SELECT count(*)::int AS n FROM yosched_dir."logins"`);
    if (n > 0) throw new BackupConflictError(SERVER_FILE_AT_STEP_2);
    decoded = await serverFileDirectoryPart(decoded);
  }
  if (!decoded || typeof decoded !== "object" || (decoded as { kind?: unknown }).kind !== "directory") {
    if (!target) throw new FirstRunNoScheduleError();
    // Card #613 3a: a first-run recovery restores what its file holds, whatever move that file carries.
    const { counts } = await runInScheduleId(target.id, () => whileMoving("recovery", () => restoreBackup(bytes, passphrase, "initial", keyFile, decoded, { serverSettings: true })));
    return { kind: "schedule", counts };
  }
  const { dirPrisma } = await import("@/lib/directory/client");
  const { validateDirectoryPayload, restoreDirectoryFirstRun, dirMigrations } = await import("./directory");
  const { forgetScheduleList } = await import("@/lib/directory/schedules");
  const one: { finished?: { made: string[]; replaced: string[] } } = {};
  const counts = await withRestoreFence(async () => {
    const restored = await (async () => { try {
      return await dirPrisma().$transaction(async (tx) => {
        const db: Db = {
          query: <T>(sql: string, ...params: unknown[]) => tx.$queryRawUnsafe<T[]>(sql, ...params),
          exec: (sql: string, ...params: unknown[]) => tx.$executeRawUnsafe(sql, ...params),
        };
        // Card #778: the first-run lock first (before any table lock), as every schedule restore takes it: the
        // setupDoneAt write below and an initial schedule restore serialize in the database too.
        await db.exec(FIRST_RUN_LOCK_SQL);
        const payload = validateDirectoryPayload(decoded, await dirMigrations(db));
        const restored = await restoreDirectoryFirstRun(db, payload, secrets);
        // Card #753 E1 (review r1): a server file finishes setup here, whatever its first schedule holds (it
        // may be empty, or erased in the file): every schedule's data is in the file, restored after sign-in.
        // A logins file leaves the schedule step open (cleared: only this step writes it, with no login yet).
        const marked = await db.exec(`UPDATE yosched_dir."server_settings" SET "setupDoneAt" = ${serverFile ? "now()" : "NULL"}, "updatedAt" = now() WHERE "id" = 'default'`);
        if (marked !== 1) throw new Error("Restore check failed for server_settings: no settings row");
        return restored;
      }, { timeout: 60_000, maxWait: 15_000 });
    } finally { forgetScheduleList(); } })(); // card #683: before the fence opens
    // Card #753 E2: a server file sets up everything in one step, inside the same fence.
    if (serverFile) {
      const { validateServerBackup } = await import("./server-backup");
      const { finishFirstRun } = await import("./server-restore");
      const db: Db = {
        query: <T>(sql: string, ...params: unknown[]) => dirPrisma().$queryRawUnsafe<T[]>(sql, ...params),
        exec: (sql: string, ...params: unknown[]) => dirPrisma().$executeRawUnsafe(sql, ...params),
      };
      one.finished = await finishFirstRun(validateServerBackup(whole, await dirMigrations(db)), passphrase, hooks);
    }
    return restored;
  });
  return { kind: "directory", counts, ...(serverFile ? { serverFile: true } : {}), ...(one.finished ? { made: one.finished.made, filled: one.finished.replaced } : {}) };
}

/** Card #612 S2c: a signed-in server administrator replaces every login, and the links of the
 *  schedules the file covers, from a logins backup (src/lib/backup/directory-restore.ts). Runs
 *  inside the restore fence (S3a: the directory gate and every ready schedule's gate), since it
 *  rewrites links in each one's users table and sign-in itself runs under the directory gate. The current state is saved first, as
 *  pre-restore-<time> in the logins folder; restoring that file undoes this. */
export async function restoreDirectory(bytes: Buffer, passphrase: string, keyFile: Buffer | null, actor: import("@/lib/directory/dir-write").ActorClaims, decodedIn?: unknown) {
  let decoded = decodedIn ?? await decodeBackup(bytes, passphrase, { keyFile }); // CPU work, outside the gates
  // Card #753 E1: a server file restores its sign-ins part here (the old route included: old tabs).
  if (decoded && typeof decoded === "object" && (decoded as { kind?: unknown }).kind === SERVER_BACKUP_KIND) decoded = await serverFileDirectoryPart(decoded);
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

/** Card #753 E2: the sign-ins step of a whole-server run, which holds the restore fence (every ready schedule's
 *  gate) and the provisioning lock. The logins restore's own transaction and checks (the caller's session,
 *  still unchanged at this step, and "a server administrator who can sign in remains: the caller"), without its
 *  logins safety copy: the run's server safety copy holds the directory. */
export async function replaceDirectoryInRun(payload: import("./directory").DirectoryPayload, actor: import("@/lib/directory/dir-write").ActorClaims) {
  const { dirPrisma } = await import("@/lib/directory/client");
  const { replaceDirectory, NO_USABLE_ADMIN } = await import("./directory-restore");
  const { isServerAdminGuardViolation } = await import("@/lib/directory/logins");
  const { BackupConflictError } = await import("./format");
  const { forgetScheduleList } = await import("@/lib/directory/schedules");
  const ids = (await freshReadySchedules()).map((s) => s.id).sort();
  try {
    return await dirPrisma().$transaction(async (tx) => {
      const db: Db = {
        query: <T>(sql: string, ...params: unknown[]) => tx.$queryRawUnsafe<T[]>(sql, ...params),
        exec: (sql: string, ...params: unknown[]) => tx.$executeRawUnsafe(sql, ...params),
      };
      return replaceDirectory(db, payload, secrets, { gatedIds: new Set(ids), actor, meta: meta(), writeSafety: async () => "" });
    }, TX);
  } catch (e) {
    if (!(e instanceof BackupFileError) && isServerAdminGuardViolation(e)) throw new BackupConflictError(NO_USABLE_ADMIN);
    throw e;
  } finally { forgetScheduleList(); }
}
