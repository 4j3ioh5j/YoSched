import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { writeGate, whileMoving } from "@/lib/write-gate";
import { DEFAULT_AUTO, SCHEDULE_ZONE_SQL, SERVER_TIME_SQL, autoHealth, inheritedAutoTime, planPrune, type AutoSettings, type AutoSettingsInput, type AutoStatus } from "./auto";
import { autoTick, startAutoBackupLoop, type AutoState, type JobDeps } from "./auto-job";
import { readySchedules, type ScheduleRow } from "@/lib/directory/schedules";
import { resolveSchedule, runInSchedule } from "@/lib/schedule-context";
import { BackupFileError, encodeMultiKeyBackup } from "./format";
import { lockKeyList, scheduleLockKeys, type ScheduleLockKeys } from "./schedule-keys";
import { ensureServerBackupRows } from "./server-rows";
import { cleanPartials, findKeyFiles, listBackupFolder, removeFiles, writeAtomic } from "./files";
import { backupDir, snapshotPayload } from "./service";
import { convertWallTime, isValidZone, resolveZone } from "../time-zone";

// Card #315: automatic daily backups, wired to the database and the backup folder.
// Card #796 S2: a schedule's files are locked to the server's key and its company's (./schedule-keys.ts), never
// to a key of its own: schedule keys are retired (making or checking one is refused). The old key columns stay:
// they still name the key file an older automatic backup opens with.

const ID = "default";

export class AutoConflictError extends Error {
  constructor(msg: string) { super(msg); this.name = "AutoConflictError"; }
}

type SettingsRow = Prisma.BackupSettingsGetPayload<object>;
type StatusRow = Prisma.BackupStatusGetPayload<object>;

/** Card #796 S5: only a server administrator may switch a schedule's automatic backups off (the owner's decision #116). */
export const AUTO_OFF_NEEDS_SERVER_ADMIN = "Only a server administrator can switch off automatic backups.";
export class AutoOffError extends Error {
  readonly status = 403;
  constructor() { super(AUTO_OFF_NEEDS_SERVER_ADMIN); this.name = "AutoOffError"; }
}

function toSettings(row: SettingsRow | null): AutoSettings {
  // Card #796 S5: no row = nobody chose = on (no migration: a rollback build reads every file this one writes).
  if (!row) return { ...DEFAULT_AUTO, autoEnabled: true };
  return {
    autoEnabled: row.autoEnabled, autoTime: row.autoTime,
    keepDaily: row.keepDaily, keepWeekly: row.keepWeekly, keepMonthly: row.keepMonthly, keepSafety: row.keepSafety,
    publicKey: row.publicKey, keyId: row.keyId, keyCreatedAt: row.keyCreatedAt, verifiedAt: row.verifiedAt,
    autoChosenAt: row.autoChosenAt,
  };
}
function toStatus(row: StatusRow | null): AutoStatus {
  return { lastAutoSuccessAt: row?.lastAutoSuccessAt ?? null, lastAutoAttemptAt: row?.lastAutoAttemptAt ?? null, lastAutoError: row?.lastAutoError ?? null };
}

/** Card #796 S5b (review #5328): the server's backup time and zone (Admin › Server), which a schedule with no
 *  settings row of its own runs at. No row there yet: 02:00 UTC, as the server's own job reads it. */
async function serverTimeTx(tx: Prisma.TransactionClient): Promise<{ autoTime: string; zone: string }> {
  const r = await tx.$queryRawUnsafe<{ autoTime: string; timeZone: string | null }[]>(SERVER_TIME_SQL);
  return { autoTime: r[0]?.autoTime ?? DEFAULT_AUTO.autoTime, zone: resolveZone(r[0]?.timeZone ?? null) };
}

/** The time a settings row made now starts with (inheritedAutoTime). Every creator of the row uses it: the zone read
 *  here cannot move before the row exists, since the only zone writer (setTimeZone) holds the row first. */
async function inheritedTimeTx(tx: Prisma.TransactionClient, now: Date): Promise<string> {
  const server = await tx.$queryRawUnsafe<{ autoTime: string; timeZone: string | null }[]>(SERVER_TIME_SQL);
  const zone = await tx.$queryRawUnsafe<{ timeZone: string | null }[]>(SCHEDULE_ZONE_SQL);
  return inheritedAutoTime(server[0], zone[0]?.timeZone ?? null, now);
}

/** Settings and status from one consistent read. zone: the zone the backup time is a wall clock in (the job's).
 *  fromServer: set when the schedule has no settings row: its time and zone are then the server's (card #796 S5b).
 *  since: when the schedule was made (the "two days" warning counts from it before the first run). */
export async function readAutoState(): Promise<AutoState & { pending: SettingsRow | null; storedZone: string | null;
  fromServer: { autoTime: string; zone: string } | null; since: Date | null }> {
  await ensureServerBackupRows();
  const ref = await resolveSchedule();
  const [s, st, prefs, server, made] = await prisma.$transaction(
    async (tx) => [
      await tx.backupSettings.findUnique({ where: { id: ID } }),
      await tx.backupStatus.findUnique({ where: { id: ID } }),
      await tx.schedulingPreferences.findFirst({ select: { timeZone: true } }),
      await serverTimeTx(tx),
      await tx.$queryRawUnsafe<{ createdAt: Date }[]>(`SELECT "createdAt" FROM yosched_dir."schedules" WHERE "id" = $1`, ref.id),
    ] as const,
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  // Card #320: the backup time is a wall clock in the Settings zone (UTC while none is chosen).
  const storedZone = prefs?.timeZone ?? null;
  const since = made[0]?.createdAt ?? null;
  if (!s) return { settings: { ...toSettings(null), autoTime: server.autoTime }, status: toStatus(st), pending: null, zone: server.zone, storedZone, fromServer: server, since };
  return { settings: toSettings(s), status: toStatus(st), pending: s, zone: resolveZone(storedZone), storedZone, fromServer: null, since };
}

/** Card #320: lock order for every writer of the backup time or the zone: backup_settings, then
 *  scheduling_preferences. Both rows exist afterwards, so FOR UPDATE always locks something. */
async function lockTimeRows(tx: Prisma.TransactionClient, now = new Date()): Promise<{ autoTime: string; storedZone: string | null }> {
  // Prisma upserts (not raw INSERTs): they fill @updatedAt, which has no database default.
  if (!(await tx.schedulingPreferences.findFirst({ select: { id: true } }))) {
    await tx.schedulingPreferences.upsert({ where: { id: "default" }, create: { id: "default" }, update: {} });
  }
  // Card #796 S5: a row made here is nobody's choice, so it is on, as no row was. Card #796 S5b: and it keeps the
  // moment the schedule ran at with no row (the server's time).
  await tx.backupSettings.upsert({ where: { id: ID }, create: { id: ID, autoEnabled: true, autoTime: await inheritedTimeTx(tx, now) }, update: {} });
  const b = await tx.$queryRaw<{ autoTime: string }[]>`SELECT "autoTime" FROM "backup_settings" WHERE "id" = ${ID} FOR UPDATE`;
  const p = await tx.$queryRaw<{ timeZone: string | null }[]>`SELECT "timeZone" FROM "scheduling_preferences" ORDER BY "id" LIMIT 1 FOR UPDATE`;
  return { autoTime: b[0].autoTime, storedZone: p[0]?.timeZone ?? null };
}

/** The zone the page was loaded with must still be the stored one, or its clock time means something else now. */
function checkZoneAtLoad(storedZone: string | null, zoneAtLoad: unknown): void {
  if (zoneAtLoad === undefined || (zoneAtLoad ?? null) !== storedZone) {
    throw new AutoConflictError("The time zone was changed since this page was opened. Reload the page.");
  }
}

/** Card #320: change the app's time zone. The backup time is converted in the same transaction,
 *  so the next automatic backup stays at the same moment. */
export async function setTimeZone(zone: string, zoneAtLoad: unknown, now = new Date()): Promise<{ timeZone: string; autoTime: string }> {
  if (!isValidZone(zone)) throw new BackupFileError("Choose a time zone from the list");
  return prisma.$transaction(async (tx) => {
    const { autoTime, storedZone } = await lockTimeRows(tx, now);
    checkZoneAtLoad(storedZone, zoneAtLoad);
    const converted = convertWallTime(autoTime, resolveZone(storedZone), zone, now);
    await tx.backupSettings.update({ where: { id: ID }, data: { autoTime: converted } });
    await tx.schedulingPreferences.updateMany({ where: {}, data: { timeZone: zone } });
    return { timeZone: zone, autoTime: converted };
  }, { timeout: 10_000 });
}

async function setStatus(data: Partial<Pick<StatusRow, "lastAutoAttemptAt" | "lastAutoSuccessAt" | "lastAutoError" | "lastBackupAt">>): Promise<void> {
  // Card #613 3a: automatic backups keep running while the company is moving, and record their status.
  await whileMoving("backup marks", () => prisma.backupStatus.upsert({ where: { id: ID }, create: { id: ID, ...data }, update: data }));
}

/** The real dependencies of the job (src/lib/backup/auto-job.ts). */
export function jobDeps(): JobDeps {
  // Card #612: the folder of the schedule the job runs in, read when used (never at creation).
  // Card #753 slice A: only the schedule's own file. The logins backup is the server's own job now
  // (src/lib/backup/server-auto.ts), with the server's settings, key and folder.
  const dir = () => backupDir();
  return {
    now: () => new Date(),
    exclusive: (fn) => writeGate.exclusive(fn),
    // Card #796 S2: the keys are read with the settings, under the gate, at every run.
    readState: async () => {
      const { settings, status, zone } = await readAutoState();
      // Switched off it is never due: the directory is not read every tick for nothing.
      return { settings, status, zone, keys: settings.autoEnabled ? lockKeyList(await scheduleLockKeys((await resolveSchedule()).id)) : [] };
    },
    recordAttempt: (at) => setStatus({ lastAutoAttemptAt: at }),
    buildPayload: () => snapshotPayload(),
    encode: (payload, keys) => encodeMultiKeyBackup(payload, keys),
    write: async (name, bytes) => { await writeAtomic(await dir(), name, bytes); },
    recordSuccess: (at) => setStatus({ lastAutoSuccessAt: at, lastAutoError: null, lastBackupAt: at }),
    recordFailure: (_at, error) => setStatus({ lastAutoError: error.slice(0, 500) }),
    recordBusy: (at, why) => writeGate.shared(() => setStatus({ lastAutoAttemptAt: at, lastAutoError: why.slice(0, 500) })),
    list: async () => listBackupFolder(await dir()),
    remove: async (names) => { await removeFiles(await dir(), names); },
    cleanPartials: async () => { await cleanPartials(await dir()); },
    log: (msg) => console.log(msg),
  };
}

/** Start the scheduler for this process (once; src/instrumentation.ts). */
export function startAutoBackups(): boolean {
  return startAutoBackupLoop(tickEverySchedule);
}

/** Card #612: each ready schedule in turn, each inside its own schedule (its settings, its gate,
 *  its folder). One schedule's failure never stops the others. Card #719: a deleted schedule (or one of
 *  a deleted company) is skipped; its last backups stay in its folder. */

/** The schedules whose automatic backups run: ready, not deleted, and (card #613 slice 3c) not of a company switched
 *  to another server: nothing can change there, and its last backups stay. */
export async function schedulesToBackUp(): Promise<ScheduleRow[]> {
  return (await readySchedules()).filter((s) => !s.deleted && !s.moved);
}

export async function tickEverySchedule(): Promise<void> {
  // Card #753 slice A: the server's own backup first; its failure never stops the schedules'.
  try {
    const { serverTick } = await import("./server-auto");
    await serverTick();
  } catch (e) {
    console.log(`[backup] the server's automatic backup check failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  // Card #796 S4: then each company's own (each one's failure is its own; tickEveryCompany never throws).
  try {
    const { tickEveryCompany } = await import("./company-auto");
    await tickEveryCompany();
  } catch (e) {
    console.log(`[backup] the companies' automatic backup check failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  let schedules;
  try { schedules = await schedulesToBackUp(); } catch (e) {
    console.log(`[backup] the schedule list couldn't be read: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  for (const s of schedules) {
    try { await runInSchedule(s, () => autoTick(jobDeps(), s.id)); } catch (e) {
      console.log(`[backup] automatic backup check failed for schedule ${s.slug}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

export type AutoView = {
  enabled: boolean;
  autoTime: string;
  /** Card #320: the stored zone (null = none chosen; send back as zoneAtLoad) and the zone in use. */
  storedZone: string | null;
  zone: string;
  /** Card #753: the server's settings only: their version (sent back as versionAtLoad). */
  version?: string;
  keepDaily: number; keepWeekly: number; keepMonthly: number; keepSafety: number;
  key: { keyId: string; createdAt: string | null; verifiedAt: string | null } | null;
  pendingKey: { keyId: string; createdAt: string | null } | null;
  /** Card #796 S2: a schedule's view only: the keys its automatic files are locked to (no key controls). */
  lockedTo?: { server: { keyId: string; createdAt: string } | null; company: { keyId: string; createdAt: string } | null };
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  health: string | null;
  folder: string;
  autoFiles: number;
  keyFilesInFolder: string[];
  folderError: string | null;
  /** Card #796 S5: the schedule's view for a person only: whether they may switch it off (a server administrator). */
  canSwitchOff?: boolean;
  /** Card #796 S5b: a schedule's view: nobody set its time, so it runs at the server's (autoTime shows that moment). */
  timeFromServer?: boolean;
};

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const shown = (k: ScheduleLockKeys["server"]) => (k ? { keyId: k.keyId, createdAt: k.keyCreatedAt } : null);

/** viewer: who reads it (the schedule's Settings): the view then says whether they may switch it off (decision #116). */
export async function getAutoView(now = new Date(), viewer?: { loginId: string }): Promise<AutoView> {
  const { settings: s, status: st, storedZone, fromServer, since } = await readAutoState();
  // Shown in the schedule's own zone (Settings). Card #796 S5b: with no row of its own the server's time, shown as
  // that moment on the schedule's clock today; saving a time makes the row, and its own time from then on.
  const zone = resolveZone(storedZone);
  const autoTime = fromServer ? convertWallTime(fromServer.autoTime, fromServer.zone, zone, now) : s.autoTime;
  const lock = await scheduleLockKeys((await resolveSchedule()).id);
  const folder = await backupDir();
  let autoFiles = 0, keyFilesInFolder: string[] = [], folderError: string | null = null;
  try {
    const names = await listBackupFolder(folder);
    const autos = names.filter((n) => n.startsWith("YoSched auto ") && n.endsWith(".yosched-backup"));
    autoFiles = autos.length - planPrune(autos, s).length; // what the keep rule leaves after the next run
    keyFilesInFolder = await findKeyFiles(folder);
  } catch (e) {
    folderError = `The backup folder can't be read (${(e as NodeJS.ErrnoException).code ?? "error"})`;
  }
  return {
    enabled: s.autoEnabled, autoTime, storedZone, zone, timeFromServer: !!fromServer,
    keepDaily: s.keepDaily, keepWeekly: s.keepWeekly, keepMonthly: s.keepMonthly, keepSafety: s.keepSafety,
    key: s.keyId ? { keyId: s.keyId, createdAt: iso(s.keyCreatedAt), verifiedAt: iso(s.verifiedAt) } : null,
    pendingKey: null, // card #796 S2: a schedule's own key is never made or checked any more
    lockedTo: { server: shown(lock.server), company: shown(lock.company) },
    lastSuccessAt: iso(st.lastAutoSuccessAt), lastAttemptAt: iso(st.lastAutoAttemptAt), lastError: st.lastAutoError,
    health: autoHealth(now, s, st, since),
    folder, autoFiles, keyFilesInFolder, folderError,
    ...(viewer ? { canSwitchOff: await isServerAdminTx(prisma, viewer.loginId) } : {}),
  };
}

/** zoneAtLoad: the stored zone the page showed (null = none chosen). A stale page is refused (409). */
export async function saveAutoSettings(v: AutoSettingsInput, zoneAtLoad: unknown): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const { storedZone } = await lockTimeRows(tx);
    checkZoneAtLoad(storedZone, zoneAtLoad);
    await tx.backupSettings.update({ where: { id: ID }, data: v });
  }, { timeout: 10_000 });
}

/** Switch on or off. Card #796: a person's switch records when (autoChosenAt), so switching on by default later
 *  never overrides a choice. Card #796 S2: switching on needs no key of the schedule's own (its files lock to the
 *  server's key; until that is made, each run records that it waits for it). */
export async function setAutoEnabled(on: boolean, by?: { loginId: string }): Promise<void> {
  const autoChosenAt = new Date();
  await prisma.$transaction(async (tx) => {
    // Card #796 S5 (decision #116): off only by a server administrator, read here under that login's row lock.
    if (!on && !(by && (await isServerAdminTx(tx, by.loginId, true)))) throw new AutoOffError();
    // Card #796 S5b (review #5336): a row made by the switch keeps the server's moment too.
    await tx.backupSettings.upsert({ where: { id: ID }, create: { id: ID, autoEnabled: on, autoChosenAt, autoTime: await inheritedTimeTx(tx, autoChosenAt) }, update: { autoEnabled: on, autoChosenAt } });
  }, { timeout: 10_000 });
}

/** Card #796 S5b: the Admin home's Turn on, for a schedule that is off with nobody's choice (it predates the record
 *  of who chose). Anything else means the page is out of date: refused (409), nothing written. */
export const AUTO_CHANGED_SINCE = "This schedule's automatic backup was changed after the page was loaded. Reload the page.";
export async function turnOnUnchosen(): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const r = await tx.$queryRaw<{ autoEnabled: boolean; autoChosenAt: Date | null }[]>`SELECT "autoEnabled", "autoChosenAt" FROM "backup_settings" WHERE "id" = ${ID} FOR UPDATE`;
    if (!r[0] || r[0].autoEnabled || r[0].autoChosenAt) throw new AutoConflictError(AUTO_CHANGED_SINCE);
    await tx.backupSettings.update({ where: { id: ID }, data: { autoEnabled: true, autoChosenAt: new Date() } });
  }, { timeout: 10_000 });
}

async function isServerAdminTx(tx: Prisma.TransactionClient | typeof prisma, loginId: string, lock = false): Promise<boolean> {
  const rows = await tx.$queryRawUnsafe<{ sa: boolean }[]>(
    `SELECT "isServerAdmin" AS sa FROM yosched_dir."logins" WHERE "id" = $1${lock ? " FOR SHARE" : ""}`, loginId);
  return rows[0]?.sa === true;
}

const p2 = (n: number) => String(n).padStart(2, "0");
export function keyFileName(createdAt: Date, keyId: string): string {
  return `YoSched key ${createdAt.getUTCFullYear()}-${p2(createdAt.getUTCMonth() + 1)}-${p2(createdAt.getUTCDate())} ${keyId}.yosched-key`;
}

/** The amber note's sentence for the header, or null. */
export async function currentAutoHealth(now = new Date()): Promise<string | null> {
  const { settings, status, since } = await readAutoState();
  return autoHealth(now, settings, status, since);
}
