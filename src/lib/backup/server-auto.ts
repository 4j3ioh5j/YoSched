import { randomBytes } from "node:crypto";
import { dirPrisma } from "@/lib/directory/client";
import { dirWrite, type ActorClaims } from "@/lib/directory/dir-write";
import { DIRECTORY_GATE, gateFor } from "@/lib/write-gate";
import { DEFAULT_AUTO, autoHealth, planPrune, type AutoSettings, type AutoSettingsInput, type AutoStatus } from "./auto";
import { autoTick, type AutoState, type JobDeps, type RunResult } from "./auto-job";
import { AutoConflictError, keyFileName, type AutoView } from "./auto-service";
import { BackupFileError, MIN_PASSPHRASE, createBackupKey, decodeBackup, encodeAutoBackup, readBackupHeader } from "./format";
import { cleanPartials, findKeyFiles, listBackupFolder, removeFiles, writeAtomic } from "./files";
import { directoryBackupDir } from "./service";
import { buildServerBackup, encodeServerBackup, type ServerBackup } from "./server-backup";
import { markSchedulesBackedUp, type BackupMark } from "./backup-marks";
import { ensureServerBackupRows } from "./server-rows";
import { isValidZone, resolveZone } from "../time-zone";

// Card #753 slice A: the server's own automatic backup (every login, the sign-in rules, the companies'
// and schedules' names and addresses: the logins backup; since slice E1 the server file, which also holds every
// company's data, src/lib/backup/server-backup.ts), with its own settings, key, time zone and
// retention in the directory (yosched_dir.server_backup_settings / server_backup_status), tied to no
// company or schedule. Its files go in the logins folder. Until card #753 the first schedule's job wrote
// them with the first schedule's settings; the first time this build reads the server's settings it
// starts them from the first schedule's settings as they are at that moment (never again after).
//
// The job (src/lib/backup/auto-job.ts) holds the DIRECTORY gate shared while it runs: a restore (which
// holds it exclusive) never runs under it. It rereads its settings and key under that gate.

const ID = "default";
export { ensureServerBackupRows };
const SERVER_KEY = "@server"; // the job's single-flight key (schedule ids never start with "@")

type SettingsRow = {
  autoEnabled: boolean; autoTime: string; timeZone: string | null;
  keepDaily: number; keepWeekly: number; keepMonthly: number; keepSafety: number;
  publicKey: string | null; keyId: string | null; keyCreatedAt: Date | null; verifiedAt: Date | null;
  pendingPublicKey: string | null; pendingKeyId: string | null; pendingKeyCreatedAt: Date | null;
  updatedAt: Date;
};
type StatusRow = { lastAutoAttemptAt: Date | null; lastAutoSuccessAt: Date | null; lastAutoError: string | null; lastBackupAt: Date | null };

function toSettings(row: SettingsRow | null): AutoSettings {
  if (!row) return { ...DEFAULT_AUTO };
  return {
    autoEnabled: row.autoEnabled, autoTime: row.autoTime,
    keepDaily: row.keepDaily, keepWeekly: row.keepWeekly, keepMonthly: row.keepMonthly, keepSafety: row.keepSafety,
    publicKey: row.publicKey, keyId: row.keyId, keyCreatedAt: row.keyCreatedAt, verifiedAt: row.verifiedAt,
  };
}
const toStatus = (row: StatusRow | null): AutoStatus => ({ lastAutoSuccessAt: row?.lastAutoSuccessAt ?? null, lastAutoAttemptAt: row?.lastAutoAttemptAt ?? null, lastAutoError: row?.lastAutoError ?? null });

/** The server's settings and status, from one consistent read (the rows made first if needed). */
export async function readServerAutoState(): Promise<AutoState & { pending: SettingsRow | null; storedZone: string | null }> {
  await ensureServerBackupRows();
  const [s, st] = await dirPrisma().$transaction(
    async (tx) => [
      await tx.serverBackupSettings.findUnique({ where: { id: ID } }),
      await tx.serverBackupStatus.findUnique({ where: { id: ID } }),
    ] as const,
    { isolationLevel: "RepeatableRead" },
  );
  const storedZone = s?.timeZone ?? null;
  return { settings: toSettings(s), status: toStatus(st), pending: s, zone: resolveZone(storedZone), storedZone };
}

async function setServerStatus(data: Partial<StatusRow>): Promise<void> {
  await dirPrisma().serverBackupStatus.upsert({ where: { id: ID }, create: { id: ID, ...data }, update: data });
}

/** The job's real dependencies: the logins folder, the server's settings and status. */
export function serverJobDeps(): JobDeps {
  const dir = () => directoryBackupDir();
  // Card #795: the schedules this run's file holds (with data), marked backed up once the file is written.
  let held: BackupMark[] = [];
  return {
    now: () => new Date(),
    exclusive: (fn) => gateFor(DIRECTORY_GATE).shared(fn),
    readState: async () => { const { settings, status, zone } = await readServerAutoState(); return { settings, status, zone }; },
    recordAttempt: (at) => setServerStatus({ lastAutoAttemptAt: at }),
    // Card #753 E1: the server file (sign-ins and every company), no longer the logins file alone.
    buildPayload: async () => { held = []; const file = await buildServerBackup(); held = scheduleMarks(file); return file; },
    // The server's file is locked to the server's own key alone (card #796: it holds every sign-in).
    encode: (payload, keys) => encodeServerBackup(() => { if (keys.length !== 1) throw new Error("internal: the server's file has one key"); return encodeAutoBackup(payload, keys[0]); }),
    write: async (name, bytes) => { await writeAtomic(dir(), name, bytes); },
    recordSuccess: async (at) => {
      await setServerStatus({ lastAutoSuccessAt: at, lastAutoError: null, lastBackupAt: at });
      const marks = held; held = [];
      await markSchedulesBackedUp(marks, (m) => console.log(m.replace("[backup]", "[backup] server:"))); // never throws
    },
    recordFailure: (_at, error) => setServerStatus({ lastAutoError: error.slice(0, 500) }),
    recordBusy: (at, why) => setServerStatus({ lastAutoAttemptAt: at, lastAutoError: why.slice(0, 500) }),
    list: () => listBackupFolder(dir()),
    remove: (names) => removeFiles(dir(), names),
    cleanPartials: () => cleanPartials(dir()),
    log: (msg) => console.log(msg.replace("[backup]", "[backup] server:")),
  };
}

/** Card #795: every schedule a server file holds with its data (not its notIncluded ones), at the file's time
 *  (the directory part's, read before the first schedule's snapshot). */
export function scheduleMarks(file: Pick<ServerBackup, "createdAt" | "companies">): BackupMark[] {
  const at = new Date(file?.createdAt);
  if (Number.isNaN(at.getTime())) return [];
  const companies = Array.isArray(file?.companies) ? file.companies : [];
  return companies.flatMap((c) => (Array.isArray(c?.schedules) ? c.schedules : []).flatMap((s) => (typeof s?.id === "string" ? [{ scheduleId: s.id, at }] : [])));
}

/** One check of the server's automatic backup (the scheduler calls it before the schedules'). */
export function serverTick(): Promise<RunResult> {
  return autoTick(serverJobDeps(), SERVER_KEY);
}

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

/** What Admin › Server shows: the same shape as a schedule's automatic-backup view. */
export async function getServerAutoView(now = new Date()): Promise<AutoView> {
  const { settings: s, status: st, pending, zone, storedZone } = await readServerAutoState();
  const folder = directoryBackupDir();
  let autoFiles = 0, keyFilesInFolder: string[] = [], folderError: string | null = null;
  try {
    const autos = (await listBackupFolder(folder)).filter((n) => n.startsWith("YoSched auto ") && n.endsWith(".yosched-backup"));
    autoFiles = autos.length - planPrune(autos, s).length;
    keyFilesInFolder = await findKeyFiles(folder);
  } catch (e) {
    folderError = `The backup folder can't be read (${(e as NodeJS.ErrnoException).code ?? "error"})`;
  }
  return {
    enabled: s.autoEnabled, autoTime: s.autoTime, storedZone, zone,
    version: pending ? pending.updatedAt.toISOString() : undefined, // sent back as versionAtLoad
    keepDaily: s.keepDaily, keepWeekly: s.keepWeekly, keepMonthly: s.keepMonthly, keepSafety: s.keepSafety,
    key: s.keyId ? { keyId: s.keyId, createdAt: iso(s.keyCreatedAt), verifiedAt: iso(s.verifiedAt) } : null,
    pendingKey: pending?.pendingKeyId ? { keyId: pending.pendingKeyId, createdAt: iso(pending.pendingKeyCreatedAt) } : null,
    lastSuccessAt: iso(st.lastAutoSuccessAt), lastAttemptAt: iso(st.lastAutoAttemptAt), lastError: st.lastAutoError,
    health: autoHealth(now, s, st),
    folder, autoFiles, keyFilesInFolder, folderError,
  };
}

/** A directory write by a server administrator (session and role rechecked under the write's locks). */
async function serverWrite<T>(actor: ActorClaims, fn: Parameters<typeof dirWrite<T>>[1]): Promise<T> {
  await ensureServerBackupRows();
  return dirWrite({ actor, requireServerAdmin: true, logins: [] }, fn);
}

/** The time, the zone and the keep counts. zoneAtLoad: the zone the page showed (null = none chosen);
 *  versionAtLoad: the settings' version the page showed (getServerAutoView's `version`). A page opened
 *  before another change of these settings is refused (409) and reloads: it never overwrites newer
 *  values (code review of card #753 slice A, W2). */
export async function saveServerAutoSettings(actor: ActorClaims, v: AutoSettingsInput, zoneAtLoad: unknown, timeZone: string | null, versionAtLoad: unknown): Promise<void> {
  if (timeZone !== null && !isValidZone(timeZone)) throw new BackupFileError("Choose a time zone from the list");
  await serverWrite(actor, async (tx) => {
    const [row] = await tx.$queryRawUnsafe<{ timeZone: string | null; updatedAt: Date }[]>(`SELECT "timeZone", "updatedAt" FROM yosched_dir."server_backup_settings" WHERE "id" = 'default' FOR UPDATE`);
    if (zoneAtLoad === undefined || (zoneAtLoad ?? null) !== (row?.timeZone ?? null)) {
      throw new AutoConflictError("The time zone was changed since this page was opened. Reload the page.");
    }
    const shown = typeof versionAtLoad === "string" ? Date.parse(versionAtLoad) : NaN;
    if (!row || shown !== row.updatedAt.getTime()) {
      throw new AutoConflictError("The server's backup settings were changed since this page was opened. Reload the page.");
    }
    await tx.serverBackupSettings.update({ where: { id: ID }, data: { ...v, timeZone } });
  });
}

/** Switch on (only with a key proved by its key file) or off. Card #796: a person's switch records when. */
export async function setServerAutoEnabled(actor: ActorClaims, on: boolean): Promise<void> {
  const autoChosenAt = new Date();
  await serverWrite(actor, async (tx) => {
    if (!on) { await tx.serverBackupSettings.update({ where: { id: ID }, data: { autoEnabled: false, autoChosenAt } }); return; }
    const n = await tx.serverBackupSettings.updateMany({ where: { id: ID, publicKey: { not: null }, keyId: { not: null }, verifiedAt: { not: null } }, data: { autoEnabled: true, autoChosenAt } });
    if (n.count === 0) throw new AutoConflictError("Make a key and check it with its key file before switching automatic backups on");
  });
}

/** Make a new key for the server's backups. It waits as "pending" (the current key keeps working) until checked. */
export async function createServerPendingKey(actor: ActorClaims, passphrase: string): Promise<{ keyFile: Buffer; fileName: string; keyId: string }> {
  if (passphrase.length < MIN_PASSPHRASE) throw new BackupFileError(`The passphrase must be at least ${MIN_PASSPHRASE} characters`);
  const k = await createBackupKey(passphrase); // CPU work, outside the transaction
  await serverWrite(actor, async (tx) => {
    await tx.serverBackupSettings.update({ where: { id: ID }, data: { pendingPublicKey: k.publicKey, pendingKeyId: k.keyId, pendingKeyCreatedAt: new Date(k.createdAt) } });
  });
  return { keyFile: k.keyFile, fileName: keyFileName(new Date(k.createdAt), k.keyId), keyId: k.keyId };
}

/** Prove the pending key with its key file and passphrase: a test backup is locked with it in memory
 *  and opened again. Only then does it become the key, and automatic backups switch on. */
export async function verifyServerPendingKey(actor: ActorClaims, keyFile: Buffer, passphrase: string, now = new Date()): Promise<{ keyId: string }> {
  const { pending } = await readServerAutoState();
  if (!pending?.pendingPublicKey || !pending.pendingKeyId) throw new AutoConflictError("There is no new key waiting to be checked. Reload the page.");
  const key = { publicKey: pending.pendingPublicKey, keyId: pending.pendingKeyId, keyCreatedAt: (pending.pendingKeyCreatedAt ?? now).toISOString() };
  const nonce = randomBytes(16).toString("hex");
  const sealed = await encodeAutoBackup({ challenge: nonce }, key);
  const head = readBackupHeader(sealed);
  if (head.format !== 2 || head.keyId !== key.keyId) throw new Error("internal: challenge header mismatch");
  const opened = (await decodeBackup(sealed, passphrase, { keyFile })) as { challenge?: string };
  if (opened?.challenge !== nonce) throw new BackupFileError("This key file doesn't fit the new key");
  await serverWrite(actor, async (tx) => {
    const n = await tx.serverBackupSettings.updateMany({
      where: { id: ID, pendingKeyId: key.keyId, pendingPublicKey: key.publicKey },
      data: {
        publicKey: key.publicKey, keyId: key.keyId, keyCreatedAt: pending.pendingKeyCreatedAt ?? now, verifiedAt: now,
        pendingPublicKey: null, pendingKeyId: null, pendingKeyCreatedAt: null, autoEnabled: true, autoChosenAt: now, // card #796: a choice
      },
    });
    if (n.count === 0) throw new AutoConflictError("The new key changed while it was being checked. Reload the page.");
  });
  return { keyId: key.keyId };
}

// --- This server: its permanent id and its name ---

export const MAX_SERVER_NAME = 100;
export class ServerNameError extends Error {
  constructor() { super(`Give the server a name of 1 to ${MAX_SERVER_NAME} characters.`); this.name = "ServerNameError"; }
}

export async function getServerIdentity(): Promise<{ id: string; name: string }> {
  const row = await dirPrisma().serverSettings.findUnique({ where: { id: "default" }, select: { serverId: true, serverName: true } });
  if (!row) throw new Error("internal: the server settings row is missing");
  return { id: row.serverId, name: row.serverName };
}

export async function setServerName(actor: ActorClaims, raw: string): Promise<void> {
  const name = raw.trim();
  if (!name || name.length > MAX_SERVER_NAME) throw new ServerNameError();
  await dirWrite({ actor, requireServerAdmin: true, logins: [] }, async (tx) => {
    await tx.serverSettings.update({ where: { id: "default" }, data: { serverName: name } });
  });
}
