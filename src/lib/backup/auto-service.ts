import { randomBytes } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { writeGate } from "@/lib/write-gate";
import { DEFAULT_AUTO, autoHealth, planPrune, type AutoSettings, type AutoSettingsInput, type AutoStatus } from "./auto";
import { autoTick, startAutoBackupLoop, type AutoState, type JobDeps } from "./auto-job";
import { readySchedules } from "@/lib/directory/schedules";
import { runInSchedule } from "@/lib/schedule-context";
import { BackupFileError, MIN_PASSPHRASE, createBackupKey, decodeBackup, encodeAutoBackup, readBackupHeader } from "./format";
import { cleanPartials, findKeyFiles, listBackupFolder, removeFiles, writeAtomic } from "./files";
import { backupDir, directoryBackupDir, directoryPayload, snapshotPayload } from "./service";
import { convertWallTime, isValidZone, resolveZone } from "../time-zone";

// Card #315: automatic daily backups, wired to the database and the backup folder.
// The private key is never stored here: the admin keeps the key file. A new key is "pending"
// until the admin proves, with the key file and its passphrase, that it opens a real backup.

const ID = "default";

export class AutoConflictError extends Error {
  constructor(msg: string) { super(msg); this.name = "AutoConflictError"; }
}

type SettingsRow = Prisma.BackupSettingsGetPayload<object>;
type StatusRow = Prisma.BackupStatusGetPayload<object>;

function toSettings(row: SettingsRow | null): AutoSettings {
  if (!row) return { ...DEFAULT_AUTO };
  return {
    autoEnabled: row.autoEnabled, autoTime: row.autoTime,
    keepDaily: row.keepDaily, keepWeekly: row.keepWeekly, keepMonthly: row.keepMonthly, keepSafety: row.keepSafety,
    publicKey: row.publicKey, keyId: row.keyId, keyCreatedAt: row.keyCreatedAt, verifiedAt: row.verifiedAt,
  };
}
function toStatus(row: StatusRow | null): AutoStatus {
  return { lastAutoSuccessAt: row?.lastAutoSuccessAt ?? null, lastAutoAttemptAt: row?.lastAutoAttemptAt ?? null, lastAutoError: row?.lastAutoError ?? null };
}

/** Settings and status from one consistent read. */
export async function readAutoState(): Promise<AutoState & { pending: SettingsRow | null; storedZone: string | null }> {
  const [s, st, prefs] = await prisma.$transaction(
    async (tx) => [
      await tx.backupSettings.findUnique({ where: { id: ID } }),
      await tx.backupStatus.findUnique({ where: { id: ID } }),
      await tx.schedulingPreferences.findFirst({ select: { timeZone: true } }),
    ] as const,
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  // Card #320: the backup time is a wall clock in the Settings zone (UTC while none is chosen).
  const storedZone = prefs?.timeZone ?? null;
  return { settings: toSettings(s), status: toStatus(st), pending: s, zone: resolveZone(storedZone), storedZone };
}

/** Card #320: lock order for every writer of the backup time or the zone: backup_settings, then
 *  scheduling_preferences. Both rows exist afterwards, so FOR UPDATE always locks something. */
async function lockTimeRows(tx: Prisma.TransactionClient): Promise<{ autoTime: string; storedZone: string | null }> {
  // Prisma upserts (not raw INSERTs): they fill @updatedAt, which has no database default.
  await tx.backupSettings.upsert({ where: { id: ID }, create: { id: ID }, update: {} });
  if (!(await tx.schedulingPreferences.findFirst({ select: { id: true } }))) {
    await tx.schedulingPreferences.upsert({ where: { id: "default" }, create: { id: "default" }, update: {} });
  }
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
    const { autoTime, storedZone } = await lockTimeRows(tx);
    checkZoneAtLoad(storedZone, zoneAtLoad);
    const converted = convertWallTime(autoTime, resolveZone(storedZone), zone, now);
    await tx.backupSettings.update({ where: { id: ID }, data: { autoTime: converted } });
    await tx.schedulingPreferences.updateMany({ where: {}, data: { timeZone: zone } });
    return { timeZone: zone, autoTime: converted };
  }, { timeout: 10_000 });
}

async function setStatus(data: Partial<Pick<StatusRow, "lastAutoAttemptAt" | "lastAutoSuccessAt" | "lastAutoError" | "lastBackupAt">>): Promise<void> {
  await prisma.backupStatus.upsert({ where: { id: ID }, create: { id: ID, ...data }, update: data });
}

/** The real dependencies of the job (src/lib/backup/auto-job.ts). */
export function jobDeps(opts: { withLogins?: boolean } = {}): JobDeps {
  // Card #612: the folder of the schedule the job runs in, read when used (never at creation).
  const dir = () => backupDir();
  // Card #612 S2a r1: the first schedule's job also writes the logins backup (every login's
  // sign-in details; a schedule's file holds none), under the same name in the logins folder,
  // encrypted with the same key, and pruned with it, so each schedule file has its logins file.
  let key: Parameters<JobDeps["encode"]>[1] | null = null;
  return {
    now: () => new Date(),
    exclusive: (fn) => writeGate.exclusive(fn),
    readState: async () => { const { settings, status, zone } = await readAutoState(); return { settings, status, zone }; },
    recordAttempt: (at) => setStatus({ lastAutoAttemptAt: at }),
    buildPayload: () => snapshotPayload(),
    encode: (payload, k) => { key = k; return encodeAutoBackup(payload, k); },
    write: async (name, bytes) => {
      if (opts.withLogins && key) {
        // Logins first: a schedule file never stands without the logins file it needs.
        await writeAtomic(directoryBackupDir(), name, await encodeAutoBackup(await directoryPayload(), key));
      }
      await writeAtomic(await dir(), name, bytes);
    },
    recordSuccess: (at) => setStatus({ lastAutoSuccessAt: at, lastAutoError: null, lastBackupAt: at }),
    recordFailure: (_at, error) => setStatus({ lastAutoError: error.slice(0, 500) }),
    recordBusy: (at, why) => writeGate.shared(() => setStatus({ lastAutoAttemptAt: at, lastAutoError: why.slice(0, 500) })),
    list: async () => listBackupFolder(await dir()),
    remove: async (names) => {
      await removeFiles(await dir(), names);
      if (opts.withLogins) await removeFiles(directoryBackupDir(), names);
    },
    cleanPartials: async () => {
      await cleanPartials(await dir());
      if (opts.withLogins) await cleanPartials(directoryBackupDir()).catch(() => {}); // the folder may not exist yet
    },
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
export async function tickEverySchedule(): Promise<void> {
  let schedules;
  try { schedules = (await readySchedules()).filter((s) => !s.deleted); } catch (e) {
    console.log(`[backup] the schedule list couldn't be read: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  for (const s of schedules) {
    try { await runInSchedule(s, () => autoTick(jobDeps({ withLogins: s.schemaName === "public" }), s.id)); } catch (e) {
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
  keepDaily: number; keepWeekly: number; keepMonthly: number; keepSafety: number;
  key: { keyId: string; createdAt: string | null; verifiedAt: string | null } | null;
  pendingKey: { keyId: string; createdAt: string | null } | null;
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  health: string | null;
  folder: string;
  autoFiles: number;
  keyFilesInFolder: string[];
  folderError: string | null;
};

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export async function getAutoView(now = new Date()): Promise<AutoView> {
  const { settings: s, status: st, pending, zone, storedZone } = await readAutoState();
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
    enabled: s.autoEnabled, autoTime: s.autoTime, storedZone, zone,
    keepDaily: s.keepDaily, keepWeekly: s.keepWeekly, keepMonthly: s.keepMonthly, keepSafety: s.keepSafety,
    key: s.keyId ? { keyId: s.keyId, createdAt: iso(s.keyCreatedAt), verifiedAt: iso(s.verifiedAt) } : null,
    pendingKey: pending?.pendingKeyId ? { keyId: pending.pendingKeyId, createdAt: iso(pending.pendingKeyCreatedAt) } : null,
    lastSuccessAt: iso(st.lastAutoSuccessAt), lastAttemptAt: iso(st.lastAutoAttemptAt), lastError: st.lastAutoError,
    health: autoHealth(now, s, st),
    folder, autoFiles, keyFilesInFolder, folderError,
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

/** Switch on (only with a key proved by its key file) or off. */
export async function setAutoEnabled(on: boolean): Promise<void> {
  if (!on) {
    await prisma.backupSettings.upsert({ where: { id: ID }, create: { id: ID, autoEnabled: false }, update: { autoEnabled: false } });
    return;
  }
  const n = await prisma.backupSettings.updateMany({ where: { id: ID, publicKey: { not: null }, keyId: { not: null }, verifiedAt: { not: null } }, data: { autoEnabled: true } });
  if (n.count === 0) throw new AutoConflictError("Make a key and check it with its key file before switching automatic backups on");
}

const p2 = (n: number) => String(n).padStart(2, "0");
export function keyFileName(createdAt: Date, keyId: string): string {
  return `YoSched key ${createdAt.getUTCFullYear()}-${p2(createdAt.getUTCMonth() + 1)}-${p2(createdAt.getUTCDate())} ${keyId}.yosched-key`;
}

/** Make a new key. It waits as "pending" (the current key keeps working) until checked. */
export async function createPendingKey(passphrase: string): Promise<{ keyFile: Buffer; fileName: string; keyId: string }> {
  if (passphrase.length < MIN_PASSPHRASE) throw new BackupFileError(`The passphrase must be at least ${MIN_PASSPHRASE} characters`);
  const k = await createBackupKey(passphrase);
  const data = { pendingPublicKey: k.publicKey, pendingKeyId: k.keyId, pendingKeyCreatedAt: new Date(k.createdAt) };
  await prisma.backupSettings.upsert({ where: { id: ID }, create: { id: ID, ...data }, update: data });
  return { keyFile: k.keyFile, fileName: keyFileName(new Date(k.createdAt), k.keyId), keyId: k.keyId };
}

/** Prove the pending key with its key file and passphrase: a real automatic backup is made to it
 *  in memory and opened again. Only then does it become the key, and automatic backups switch on. */
export async function verifyPendingKey(keyFile: Buffer, passphrase: string, now = new Date()): Promise<{ keyId: string }> {
  const { pending } = await readAutoState();
  if (!pending?.pendingPublicKey || !pending.pendingKeyId) throw new AutoConflictError("There is no new key waiting to be checked. Reload the page.");
  const key = { publicKey: pending.pendingPublicKey, keyId: pending.pendingKeyId, keyCreatedAt: (pending.pendingKeyCreatedAt ?? now).toISOString() };
  const nonce = randomBytes(16).toString("hex");
  const sealed = await encodeAutoBackup({ challenge: nonce }, key);
  const head = readBackupHeader(sealed);
  if (head.format !== 2 || head.keyId !== key.keyId) throw new Error("internal: challenge header mismatch");
  const opened = (await decodeBackup(sealed, passphrase, { keyFile })) as { challenge?: string };
  if (opened?.challenge !== nonce) throw new BackupFileError("This key file doesn't fit the new key");
  const n = await prisma.backupSettings.updateMany({
    where: { id: ID, pendingKeyId: key.keyId, pendingPublicKey: key.publicKey },
    data: {
      publicKey: key.publicKey, keyId: key.keyId, keyCreatedAt: pending.pendingKeyCreatedAt ?? now, verifiedAt: now,
      pendingPublicKey: null, pendingKeyId: null, pendingKeyCreatedAt: null, autoEnabled: true,
    },
  });
  if (n.count === 0) throw new AutoConflictError("The new key changed while it was being checked. Reload the page.");
  return { keyId: key.keyId };
}

/** The amber note's sentence for the header, or null. */
export async function currentAutoHealth(now = new Date()): Promise<string | null> {
  const { settings, status } = await readAutoState();
  return autoHealth(now, settings, status);
}
