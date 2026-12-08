import path from "node:path";
import { Prisma } from "@/generated/dir/client";
import { dirPrisma } from "@/lib/directory/client";
import type { ActorClaims } from "@/lib/directory/dir-write";
import { assembleCompanyPackage, validateCompanyPackage, type CompanyPackage, type CompanyPackageSchedule, type PackageLoginRow } from "@/lib/directory/company-package";
import { DIRECTORY_GATE, gateFor } from "@/lib/write-gate";
import { DEFAULT_AUTO, autoHealth, parseAutoSettings, planPrune, type AutoSettings, type AutoStatus } from "./auto";
import { autoTick, type AutoState, type JobDeps, type RunResult } from "./auto-job";
import { AutoConflictError } from "./auto-service";
import { markSchedulesBackedUp, type BackupMark } from "./backup-marks";
import { CompanyKeyError, companyBackupWrite } from "./company-key";
import { BackupConflictError, BackupFileError, MAX_UNPACKED_BYTES, encodeMultiKeyBackup } from "./format";
import { cleanPartials, listBackupFolder, removeFiles, writeAtomic } from "./files";
import { backupRoot } from "./root";
import { companyLockKeys, lockKeyList, type ScheduleLockKeys } from "./schedule-keys";
import { Changed, snapshotOf } from "./server-backup";
import { ensureServerBackupRows } from "./server-rows";
import { isValidZone, resolveZone } from "../time-zone";
import type { BackupPayload } from "./tables";

// Card #796 S4: a company's automatic backup. One file per company in backupRoot()/companies/<companyId>/, built by
// the system (no person's permission is asked: the company's own settings switch it on), holding who the people
// are and nothing more (the owner's decision #117: names and emails; passwords and two-factor keys stay only in
// the server's file), the SMTP password cleared as in a Company Admin's export (a restore keeps the one here).
// It is locked to the server's key and the company's own checked key (format 3, the keys read under the job's
// gate at every run, as a schedule's), and checked by the company restore's own validator before it is written.
//
// The job (auto-job.ts) holds the DIRECTORY gate shared while it runs (a company restore holds it exclusive, so it
// never runs under one) and each schedule's gate exclusive for that schedule's snapshot, as the server's file is
// built. It rereads its settings, the company and the keys under the directory gate. A deleted company is never
// backed up (its folder and files stay). Its time and zone are the server's until the company chooses its own.

/** A company's folder name: its id, as this server makes them (never a path). */
const COMPANY_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Shown when the company's data is over the file limits: nothing is written. */
export const COMPANY_TOO_BIG = "This company's data is too big for one file, so its automatic backup wasn't made. Each schedule's own backup still runs.";
/** Card #796 decision #116: only a server administrator may switch automatic backups off. */
export const OFF_NEEDS_SERVER_ADMIN = "Only a server administrator can switch off a company's automatic backups.";
const STALE = "The company's backup settings were changed since this page was opened. Reload the page.";

export function companyBackupDir(companyId: string): string {
  if (!COMPANY_ID_RE.test(companyId)) throw new Error("internal: not a company id");
  return path.join(backupRoot(), "companies", companyId);
}

type SettingsRow = Prisma.CompanyBackupSettingsGetPayload<object>;
export type CompanyAutoState = AutoState & {
  /** The company is in use (active, not deleted): only then can it be due. */
  live: boolean;
  row: SettingsRow | null;
  /** The company's own choices (null = the server's). */
  storedTime: string | null;
  storedZone: string | null;
  /** Card #796 S5b: when the company was made (the "two days" warning counts from it before the first run). */
  since: Date | null;
};

/** The company's settings and status, and the server's time and zone, from one consistent read. Switched on only
 *  while the company is in use. */
export async function readCompanyAutoState(companyId: string): Promise<CompanyAutoState> {
  await ensureServerBackupRows();
  const [c, row, st, server] = await dirPrisma().$transaction(
    async (tx) => [
      await tx.company.findUnique({ where: { id: companyId }, select: { status: true, deletedAt: true, createdAt: true } }),
      await tx.companyBackupSettings.findUnique({ where: { companyId } }),
      await tx.companyBackupStatus.findUnique({ where: { companyId } }),
      await tx.serverBackupSettings.findUnique({ where: { id: "default" }, select: { autoTime: true, timeZone: true } }),
    ] as const,
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead },
  );
  const live = !!c && c.status === "active" && !c.deletedAt;
  const settings: AutoSettings = {
    ...DEFAULT_AUTO,
    // Card #796 S5: on until a person chooses (no row, or a row nobody chose for: this table was made with the
    // "chosen" record, so a NULL there is never a choice). No migration, so a rollback build reads every file.
    autoEnabled: live && (!row || !row.autoChosenAt || row.autoEnabled),
    autoTime: row?.autoTime ?? server?.autoTime ?? DEFAULT_AUTO.autoTime,
    keepDaily: row?.keepDaily ?? DEFAULT_AUTO.keepDaily, keepWeekly: row?.keepWeekly ?? DEFAULT_AUTO.keepWeekly, keepMonthly: row?.keepMonthly ?? DEFAULT_AUTO.keepMonthly,
    autoChosenAt: row?.autoChosenAt ?? null,
  };
  const status: AutoStatus = { lastAutoSuccessAt: st?.lastAutoSuccessAt ?? null, lastAutoAttemptAt: st?.lastAutoAttemptAt ?? null, lastAutoError: st?.lastAutoError ?? null };
  return { settings, status, zone: resolveZone(row?.timeZone ?? server?.timeZone ?? null), live, row, storedTime: row?.autoTime ?? null, storedZone: row?.timeZone ?? null, since: c?.createdAt ?? null };
}

// --- The file ---

export type CompanyBuildHooks = {
  /** Tests: the size bound (default: the restore limit). */
  maxBytes?: number;
  /** Tests: after a schedule's snapshot, its gate released. */
  afterSnapshot?: (scheduleId: string, attempt: number) => Promise<void>;
};

const fail = (m: string): never => { throw new BackupFileError(m); };

async function buildOnce(companyId: string, attempt: number, hooks: CompanyBuildHooks): Promise<{ pkg: CompanyPackage; startedAt: Date }> {
  const startedAt = new Date(); // before the first snapshot (card #795: the schedules count as backed up from here)
  const c = await dirPrisma().company.findUnique({ where: { id: companyId }, select: { slug: true, name: true, status: true, deletedAt: true } });
  if (!c || c.status !== "active" || c.deletedAt) fail("The company was deleted, so its automatic backup wasn't made.");
  // As a Company Admin's export: the company's schedules that are not deleted, every one of them ready.
  const rows = await dirPrisma().schedule.findMany({
    where: { companyId, deletedAt: null }, select: { id: true, slug: true, name: true, status: true, schemaName: true }, orderBy: { slug: "asc" },
  });
  if (rows.some((s) => s.status !== "ready")) fail("A schedule of this company is being made or rebuilt, so its automatic backup waits. It tries again in an hour.");
  const maxBytes = hooks.maxBytes ?? MAX_UNPACKED_BYTES;
  const schedules: CompanyPackageSchedule[] = [];
  let total = 0;
  for (const s of rows) {
    const backup: BackupPayload = await snapshotOf({ id: s.id, schemaName: s.schemaName });
    total += Buffer.byteLength(JSON.stringify(backup));
    if (total > maxBytes) fail(COMPANY_TOO_BIG); // before the next snapshot is kept; nothing is written
    schedules.push({ id: s.id, slug: s.slug, name: s.name, backup });
    await hooks.afterSnapshot?.(s.id, attempt);
  }
  // Who the people are (never how they sign in: not even read), the administrators and this server, in one read.
  const { admins, logins, server } = await dirPrisma().$transaction(async (tx) => {
    const admins = (await tx.$queryRawUnsafe<{ loginId: string }[]>(
      `SELECT "loginId" FROM yosched_dir."company_admins" WHERE "companyId" = $1 ORDER BY "loginId"`, companyId)).map((a) => a.loginId);
    const ids = new Set<string>(admins);
    for (const s of schedules) for (const u of s.backup.tables.users ?? []) if (typeof u.loginId === "string") ids.add(u.loginId);
    const people = await tx.$queryRawUnsafe<{ id: string; email: string | null; name: string }[]>(
      `SELECT "id", "email", "name" FROM yosched_dir."logins" WHERE "id" = ANY($1::text[]) ORDER BY "id"`, [...ids].sort());
    const logins: PackageLoginRow[] = people.map((p) => ({ id: p.id, email: p.email, name: p.name, passwordHash: null, totpSecret: null, totpEnabled: false, mustChangePassword: false }));
    const server = (await tx.$queryRawUnsafe<{ id: string; name: string }[]>(
      `SELECT "serverId" AS id, "serverName" AS name FROM yosched_dir."server_settings" WHERE "id" = 'default'`))[0];
    return { admins, logins, server };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  if (!server) fail("This server has no id yet, so the company's automatic backup wasn't made.");
  const pkg = assembleCompanyPackage({
    server, company: { id: companyId, slug: c!.slug, name: c!.name }, schedules, admins, logins,
    signInDetails: false, keepMailPassword: false, // decision #117; the SMTP password is the server's secret
    revealTotp: () => { throw new Error("internal: a company file holds no two-factor keys"); },
    appVersion: process.env.YOSCHED_VERSION ?? "", createdAt: startedAt.toISOString(),
  });
  // Never write a file the company restore would refuse (lesson: backup exports are restorable): its own check.
  try {
    validateCompanyPackage(JSON.parse(JSON.stringify(pkg)), { migrations: "notNewer", maxSchedules: Number.POSITIVE_INFINITY });
  } catch (e) {
    if (e instanceof BackupFileError || e instanceof BackupConflictError) fail(`The company's backup couldn't be restored, so it wasn't made: ${e.message}`);
    throw e;
  }
  return { pkg, startedAt };
}

/** The company's file contents. The caller holds the directory gate shared (the job does). A schedule that changes
 *  while the file is made starts the build again once; a second change fails the run (tried again in an hour). */
export async function buildCompanyAutoPackage(companyId: string, hooks: CompanyBuildHooks = {}): Promise<{ pkg: CompanyPackage; startedAt: Date }> {
  if (gateFor(DIRECTORY_GATE).holding() === null) throw new Error("internal: a company backup outside the directory gate");
  try {
    return await buildOnce(companyId, 0, hooks);
  } catch (e) {
    if (!(e instanceof Changed)) throw e;
  }
  try {
    return await buildOnce(companyId, 1, hooks);
  } catch (e) {
    if (e instanceof Changed) fail("A schedule of this company changed during the backup (it was added, rebuilt or deleted). It tries again in an hour.");
    throw e;
  }
}

// --- The job ---

async function setStatus(companyId: string, data: { lastAutoAttemptAt?: Date; lastAutoSuccessAt?: Date; lastAutoError?: string | null }): Promise<void> {
  await dirPrisma().companyBackupStatus.upsert({ where: { companyId }, create: { companyId, ...data }, update: data });
}

/** The job's real dependencies for one company. */
export function companyJobDeps(companyId: string, hooks: CompanyBuildHooks = {}): JobDeps {
  const dir = () => companyBackupDir(companyId);
  const log = (msg: string) => console.log(msg.replace("[backup]", `[backup] company ${companyId}:`));
  let held: BackupMark[] = []; // card #795: the schedules this run's file holds, marked once it is written
  return {
    now: () => new Date(),
    exclusive: (fn) => gateFor(DIRECTORY_GATE).shared(fn),
    // The settings, the company and the keys, read again under the gate at every run.
    readState: async () => {
      const { settings, status, zone } = await readCompanyAutoState(companyId);
      return { settings, status, zone, keys: settings.autoEnabled ? lockKeyList(await companyLockKeys(companyId)) : [] };
    },
    recordAttempt: (at) => setStatus(companyId, { lastAutoAttemptAt: at }),
    buildPayload: async () => {
      held = [];
      const { pkg, startedAt } = await buildCompanyAutoPackage(companyId, hooks);
      held = pkg.schedules.flatMap((s) => (typeof s.id === "string" ? [{ scheduleId: s.id, at: startedAt }] : []));
      return pkg;
    },
    encode: async (payload, keys) => {
      try {
        return await encodeMultiKeyBackup(payload, keys);
      } catch (e) {
        if (e instanceof BackupFileError && /too large/i.test(e.message)) fail(COMPANY_TOO_BIG);
        throw e;
      }
    },
    write: async (name, bytes) => { await writeAtomic(dir(), name, bytes); },
    recordSuccess: async (at) => {
      await setStatus(companyId, { lastAutoSuccessAt: at, lastAutoError: null });
      const marks = held; held = [];
      await markSchedulesBackedUp(marks, log); // never throws
    },
    recordFailure: (_at, error) => setStatus(companyId, { lastAutoError: error.slice(0, 500) }),
    recordBusy: (at, why) => setStatus(companyId, { lastAutoAttemptAt: at, lastAutoError: why.slice(0, 500) }),
    list: () => listBackupFolder(dir()),
    remove: (names) => removeFiles(dir(), names),
    cleanPartials: () => cleanPartials(dir()),
    log,
  };
}

/** One check of a company's automatic backup (one run at a time per company). */
export function companyTick(companyId: string): Promise<RunResult> {
  return autoTick(companyJobDeps(companyId), `@company:${companyId}`);
}

/** Every company in use, in turn (the scheduler calls it after the server's, before the schedules'). One company's
 *  failure never stops the others. A deleted company is skipped; its files stay in its folder. */
/** The companies whose automatic backups run: active, not deleted, and (card #613 slice 3c) not switched to another
 *  server: nothing can change there, and its last backups stay. */
export async function companiesToBackUp(): Promise<string[]> {
  const { switchedCompanyIds } = await import("@/lib/directory/company-moves");
  const switched = await switchedCompanyIds();
  return (await dirPrisma().company.findMany({ where: { status: "active", deletedAt: null }, select: { id: true }, orderBy: { id: "asc" } }))
    .map((c) => c.id).filter((id) => !switched.has(id));
}

export async function tickEveryCompany(): Promise<void> {
  let ids: string[];
  try {
    ids = await companiesToBackUp();
  } catch (e) {
    console.log(`[backup] the company list couldn't be read: ${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  for (const id of ids) {
    try { await companyTick(id); } catch (e) {
      console.log(`[backup] automatic backup check failed for company ${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

// --- What the company page shows, and its changes ---

export type CompanyAutoView = {
  enabled: boolean;
  /** A person has switched it on or off (never chosen: S5 may switch it on by default). */
  chosen: boolean;
  /** The company's own time and zone (null = the server's), and the ones in use. */
  autoTime: string | null;
  timeZone: string | null;
  effectiveTime: string;
  zone: string;
  /** The settings' version, sent back as versionAtLoad (null: never saved). */
  version: string | null;
  keepDaily: number; keepWeekly: number; keepMonthly: number;
  lockedTo: { server: { keyId: string; createdAt: string } | null; company: { keyId: string; createdAt: string } | null };
  lastSuccessAt: string | null;
  lastAttemptAt: string | null;
  lastError: string | null;
  health: string | null;
  /** The automatic files the keep rule leaves after the next run. */
  autoFiles: number;
  folderError: string | null;
  /** The reader may switch it off (a server administrator: decision #116). */
  canSwitchOff: boolean;
};

const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);
const shown = (k: ScheduleLockKeys["server"]) => (k ? { keyId: k.keyId, createdAt: k.keyCreatedAt } : null);

/** The caller has checked the reader manages the company. */
export async function getCompanyAutoView(companyId: string, reader: { isServerAdmin: boolean }, now = new Date()): Promise<CompanyAutoView> {
  const { settings: s, status: st, zone, row, storedTime, storedZone, since } = await readCompanyAutoState(companyId);
  const lock = await companyLockKeys(companyId);
  let autoFiles = 0, folderError: string | null = null;
  try {
    const autos = (await listBackupFolder(companyBackupDir(companyId))).filter((n) => n.startsWith("YoSched auto ") && n.endsWith(".yosched-backup"));
    autoFiles = autos.length - planPrune(autos, s).length;
  } catch (e) {
    folderError = `The backup folder can't be read (${(e as NodeJS.ErrnoException).code ?? "error"})`;
  }
  return {
    enabled: s.autoEnabled, chosen: !!row?.autoChosenAt,
    autoTime: storedTime, timeZone: storedZone, effectiveTime: s.autoTime, zone,
    version: row ? row.updatedAt.toISOString() : null,
    keepDaily: s.keepDaily, keepWeekly: s.keepWeekly, keepMonthly: s.keepMonthly,
    lockedTo: { server: shown(lock.server), company: shown(lock.company) },
    lastSuccessAt: iso(st.lastAutoSuccessAt), lastAttemptAt: iso(st.lastAutoAttemptAt), lastError: st.lastAutoError,
    health: autoHealth(now, s, st, since),
    autoFiles, folderError,
    canSwitchOff: reader.isServerAdmin,
  };
}

export type CompanyAutoInput = { autoTime: string | null; timeZone: string | null; keepDaily: number; keepWeekly: number; keepMonthly: number };

/** The time (null = the server's), the zone (null = the server's) and the keep counts, each bounded. */
export function parseCompanyAutoSettings(raw: unknown): { ok: true; value: CompanyAutoInput } | { ok: false; error: string } {
  const b = raw as Record<string, unknown> | null;
  if (!b || typeof b !== "object") return { ok: false, error: "Nothing to save" };
  if (b.autoTime !== null && typeof b.autoTime !== "string") return { ok: false, error: "Enter the time as HH:MM on the 24-hour clock, for example 01:00" };
  if (b.timeZone !== null && (typeof b.timeZone !== "string" || !isValidZone(b.timeZone))) return { ok: false, error: "Choose a time zone from the list" };
  // The schedule's rules for the time and the keep counts (a company has no safety copies of its own).
  const p = parseAutoSettings({ ...b, autoTime: b.autoTime ?? "00:00", keepSafety: DEFAULT_AUTO.keepSafety });
  if (!p.ok) return p;
  const { keepDaily, keepWeekly, keepMonthly } = p.value;
  return { ok: true, value: { autoTime: b.autoTime as string | null, timeZone: b.timeZone as string | null, keepDaily, keepWeekly, keepMonthly } };
}

/** The time, the zone and the keep counts, by the company's administrators or a server administrator. versionAtLoad:
 *  the version the page showed (null: never saved). A page opened before another change is refused (409). */
export async function saveCompanyAutoSettings(actor: ActorClaims, companyId: string, v: CompanyAutoInput, versionAtLoad: unknown): Promise<void> {
  await companyBackupWrite(actor, companyId, "company_backup_settings", async (tx) => {
    const [row] = await tx.$queryRawUnsafe<{ updatedAt: Date }[]>(
      `SELECT "updatedAt" FROM yosched_dir."company_backup_settings" WHERE "companyId" = $1 FOR UPDATE`, companyId);
    const fresh = row
      ? typeof versionAtLoad === "string" && Date.parse(versionAtLoad) === row.updatedAt.getTime()
      : versionAtLoad === null;
    if (!fresh) throw new AutoConflictError(STALE);
    await tx.companyBackupSettings.upsert({ where: { companyId }, create: { companyId, ...v, autoEnabled: true }, update: v }); // card #796 S5: nobody's choice = on
  });
}

/** Switch on (the company's administrators or a server administrator) or off (a server administrator only: decision
 *  #116, decided again here under the actor's login lock). A person's switch records when (autoChosenAt). */
export async function setCompanyAutoEnabled(actor: ActorClaims, companyId: string, on: boolean): Promise<void> {
  const autoChosenAt = new Date();
  await companyBackupWrite(actor, companyId, "company_backup_settings", async (tx) => {
    if (!on) {
      const [me] = await tx.$queryRawUnsafe<{ isServerAdmin: boolean }[]>(`SELECT "isServerAdmin" FROM yosched_dir."logins" WHERE "id" = $1`, actor.loginId);
      if (!me?.isServerAdmin) throw new CompanyKeyError(OFF_NEEDS_SERVER_ADMIN, 403);
    }
    await tx.companyBackupSettings.upsert({ where: { companyId }, create: { companyId, autoEnabled: on, autoChosenAt }, update: { autoEnabled: on, autoChosenAt } });
  });
}
