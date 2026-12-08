// Card #753 slice E1: the server backup is ONE file (the owner's answer to question 107): the logins backup as
// it has always been (the directory part: every login, the sign-in rules, Server Admins, company admins, the
// companies' and schedules' names and addresses, this server's id, name and backup settings), then one section
// per company laid out exactly as a company package (format 2, with sign-in details), deleted companies and
// schedules included: their data still exists here and this file is how it comes back. Schedules being made,
// imported or rebuilt have no data yet; the file lists them in notIncluded.
//
// The automatic server job, the download and (slice E2) the whole-server safety copy all use buildServerBackup.
// It holds the directory gate SHARED for the whole build (as the server job always did) and one schedule's
// gate at a time, exclusive, for that schedule's snapshot; never the provisioning lock or an advisory lock, so
// it never waits on an erase while holding a schedule's gate. A schedule that changes while the file is made
// starts the build again once; a second change fails it.

import { dirPrisma } from "@/lib/directory/client";
import { runInSchedule } from "@/lib/schedule-context";
import { DIRECTORY_GATE, gateFor } from "@/lib/write-gate";
import { assembleCompanyPackage, validateCompanyPackage, type CompanyPackage, type PackageLoginRow } from "@/lib/directory/company-package";
import { SERVER_ID_RE } from "./server-part";
import { BackupConflictError, BackupFileError, MAX_UNPACKED_BYTES, encodeBackup } from "./format";
import { validateDirectoryPayload, type DirectoryPayload } from "./directory";
import { SERVER_BACKUP_KIND, type BackupPayload } from "./tables";
import type { Db } from "./engine";

export { SERVER_BACKUP_KIND };
/** The newest server-file format this build writes and reads. */
export const SERVER_BACKUP_FORMAT = 1;

export type NotIncluded = { scheduleId: string; companyId: string; slug: string; name: string; status: string };
export type ServerBackup = {
  kind: typeof SERVER_BACKUP_KIND;
  serverBackupFormat: 1;
  appVersion: string;
  createdAt: string;
  server: { id: string; name: string };
  /** The logins backup exactly as the logins file holds it (format 8). */
  directory: DirectoryPayload;
  /** One per company the directory part lists, each a format-2 company package with sign-in details and the
   *  SMTP password as stored (this is a same-server recovery file). */
  companies: CompanyPackage[];
  /** Every schedule of a company in the file that had no data to save (being made, imported or rebuilt). */
  notIncluded: NotIncluded[];
};

const NOT_READY = ["provisioning", "importing", "rebuilding"];

/** The server changed while its backup was being made (twice). */
export class ServerBackupChangedError extends BackupConflictError {
  constructor() { super("The server changed during the backup (a schedule was added, rebuilt, deleted for good or moved). Try again; the automatic backup tries again at its next run."); this.name = "ServerBackupChangedError"; }
}
/** Over the producer's limits: nothing is written. */
export class ServerBackupTooBigError extends BackupFileError {
  constructor() { super("This server's data is too big for one file, so the server backup wasn't made. Each schedule's own backup still runs."); this.name = "ServerBackupTooBigError"; }
}
/** A schedule listed by the directory read is gone, erased or no longer ready when its turn comes. Card #796 S4:
 *  the company job's build meets it too (snapshotOf). */
export class Changed extends Error {}

export type ServerBuildHooks = {
  /** Tests: after the directory read of each attempt (0, then 1 after a change). */
  afterDirectory?: (attempt: number) => Promise<void>;
  /** Tests: after a schedule's snapshot, its gate released. */
  afterSnapshot?: (scheduleId: string, attempt: number) => Promise<void>;
  /** Tests: the size bound (default: the restore limit, 1 GB of JSON). */
  maxBytes?: number;
  /** Card #753 E2: the safety copy of a whole-server run, which already holds the restore fence (@directory and
   *  every ready schedule exclusive; the gates are re-entrant). Nothing can change under it: no retry. */
  held?: boolean;
};

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

async function readNotIncluded(db: Db): Promise<NotIncluded[]> {
  return db.query<NotIncluded>(
    `SELECT s."id" AS "scheduleId", s."companyId", s."slug", s."name", s."status" FROM yosched_dir."schedules" s
       JOIN yosched_dir."companies" c ON c."id" = s."companyId" AND c."status" = 'active'
      WHERE s."status" = ANY($1::text[]) ORDER BY s."id"`, NOT_READY);
}

/** One schedule's snapshot under its own gate (exclusive), its row read again under that gate. Card #796 S4: the
 *  company job's too (the caller holds the directory gate shared, as here). */
export async function snapshotOf(s: { id: string; schemaName: string }): Promise<BackupPayload> {
  const { snapshotPayload } = await import("./service");
  const still = async () => {
    const now = await dirPrisma().schedule.findUnique({ where: { id: s.id }, select: { status: true, schemaName: true } });
    return now?.status === "ready" && now.schemaName === s.schemaName;
  };
  return gateFor(s.id).exclusive(async () => {
    if (!(await still())) throw new Changed();
    try {
      return await runInSchedule({ id: s.id, schemaName: s.schemaName }, () => snapshotPayload());
    } catch (e) {
      if (!(await still())) throw new Changed();
      throw e;
    }
  });
}

async function buildOnce(attempt: number, hooks: ServerBuildHooks): Promise<ServerBackup> {
  const { directorySnapshot } = await import("./service");
  const { payload: directory, extra: notIncluded } = await directorySnapshot(readNotIncluded);
  await hooks.afterDirectory?.(attempt);
  const meta = directory.directory;
  if (!meta || !directory.server) throw new Error("internal: the directory part has no companies or server part");
  const maxBytes = hooks.maxBytes ?? MAX_UNPACKED_BYTES;
  let total = Buffer.byteLength(JSON.stringify(directory));
  if (total > maxBytes) throw new ServerBackupTooBigError();
  const payloads = new Map<string, BackupPayload>();
  for (const s of [...meta.schedules].sort(byId)) {
    const payload = await snapshotOf(s);
    total += Buffer.byteLength(JSON.stringify(payload));
    if (total > maxBytes) throw new ServerBackupTooBigError(); // before the next snapshot is kept
    payloads.set(s.id, payload);
    await hooks.afterSnapshot?.(s.id, attempt);
  }
  const logins = directory.tables.logins.map((l) => l as unknown as PackageLoginRow).sort(byId);
  const appVersion = process.env.YOSCHED_VERSION ?? "";
  const createdAt = directory.createdAt;
  const companies = [...meta.companies].sort(byId).map((c) => assembleCompanyPackage({
    server: { id: directory.server!.id, name: directory.server!.name },
    company: { id: c.id, slug: c.slug, name: c.name },
    schedules: meta.schedules.filter((s) => s.companyId === c.id).sort(byId).map((s) => ({ id: s.id, slug: s.slug, name: s.name, backup: payloads.get(s.id)! })),
    admins: (directory.companyAdmins ?? []).filter((a) => a.companyId === c.id).map((a) => a.loginId).sort(),
    logins, signInDetails: true, keepMailPassword: true,
    revealTotp: (readable) => readable, // the directory part holds the keys readable already
    appVersion, createdAt,
  }));
  const file: ServerBackup = {
    kind: SERVER_BACKUP_KIND, serverBackupFormat: 1, appVersion, createdAt,
    server: { id: directory.server.id, name: directory.server.name },
    directory, companies, notIncluded: notIncluded.map((n) => ({ scheduleId: n.scheduleId, companyId: n.companyId, slug: n.slug, name: n.name, status: n.status })),
  };
  // Never write a file this build's own restore would refuse (lesson: backup exports are restorable).
  try {
    validateServerBackup(JSON.parse(JSON.stringify(file)), directory.migrations);
  } catch (e) {
    if (e instanceof BackupFileError || e instanceof BackupConflictError) throw new BackupFileError(`The server backup couldn't be restored, so it wasn't made: ${e.message}`);
    throw e;
  }
  return file;
}

/** The server file's contents, from one directory read and each schedule's own consistent snapshot. */
export async function buildServerBackup(hooks: ServerBuildHooks = {}): Promise<ServerBackup> {
  if (hooks.held) {
    if (gateFor(DIRECTORY_GATE).holding() !== "exclusive") throw new Error("internal: a held server backup outside the restore fence");
    try {
      return await buildOnce(0, hooks);
    } catch (e) {
      if (e instanceof Changed) throw new Error("internal: the server changed under the restore fence");
      throw e;
    }
  }
  return gateFor(DIRECTORY_GATE).shared(async () => {
    try {
      return await buildOnce(0, hooks);
    } catch (e) {
      if (!(e instanceof Changed)) throw e;
    }
    try {
      return await buildOnce(1, hooks);
    } catch (e) {
      if (e instanceof Changed) throw new ServerBackupChangedError();
      throw e;
    }
  });
}

/** The download: the server file locked with a passphrase. */
/** Card #795: `scheduleIds`, every schedule the file holds with its data (marked backed up at `createdAt`). */
export async function createServerBackupFile(passphrase: string): Promise<{ bytes: Buffer; createdAt: Date; scheduleIds: string[] }> {
  const file = await buildServerBackup();
  const scheduleIds = file.companies.flatMap((c) => c.schedules.flatMap((s) => (typeof s.id === "string" ? [s.id] : [])));
  return { bytes: await encodeServerBackup(() => encodeBackup(file, passphrase)), createdAt: new Date(file.createdAt), scheduleIds };
}

/** Encoding over the file limits is the same plain refusal as a build over them. */
export async function encodeServerBackup(encode: () => Promise<Buffer>): Promise<Buffer> {
  try {
    return await encode();
  } catch (e) {
    if (e instanceof BackupFileError && /too large/i.test(e.message)) throw new ServerBackupTooBigError();
    throw e;
  }
}

// --- Checking a file ---

const SHAPE = "The server backup's contents are not in the expected shape";
const fail = (m: string): never => { throw new BackupFileError(m); };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).length === keys.length && keys.every((k) => k in o);

/** Check a decoded server file BEFORE anything is touched. `dirApplied`: this server's directory migrations.
 *  Each part is checked by its own validator (the directory part as a logins backup; each section as a
 *  company package, its schedules' data accepted when made by this build or an older one), then the parts
 *  against each other: one server, every company and schedule where the directory part says, every person's
 *  sign-in details the same in both. */
export function validateServerBackup(raw: unknown, dirApplied: string[]): ServerBackup {
  if (!isObj(raw) || raw.kind !== SERVER_BACKUP_KIND) fail(SHAPE);
  const p = raw as Record<string, unknown>;
  if (typeof p.serverBackupFormat === "number" && p.serverBackupFormat > SERVER_BACKUP_FORMAT) throw new BackupConflictError("This server backup was made by a newer YoSched. Update this server first, then restore it.");
  if (p.serverBackupFormat !== 1) fail(SHAPE);
  if (!exactKeys(p, ["kind", "serverBackupFormat", "appVersion", "createdAt", "server", "directory", "companies", "notIncluded"])) fail(SHAPE);
  if (typeof p.appVersion !== "string" || typeof p.createdAt !== "string") fail(SHAPE);
  const sv = p.server;
  if (!isObj(sv) || !exactKeys(sv, ["id", "name"]) || typeof sv.id !== "string" || !SERVER_ID_RE.test(sv.id) || typeof sv.name !== "string" || sv.name.length > 200) fail("The server backup's server is damaged");
  const server = sv as { id: string; name: string };

  const dir = validateDirectoryPayload(p.directory, dirApplied);
  if ((dir.format !== 8 && dir.format !== 9 && dir.format !== 10 && dir.format !== 11) || !dir.directory || !dir.server) fail("The server backup's sign-ins part is damaged"); // card #796: 9 adds company backup keys and settings; card #613 slice 2: 10 adds the other servers
  if (dir.server!.id !== server.id || dir.server!.name !== server.name) fail("The server backup's parts name different servers");
  const meta = dir.directory!;
  const metaCompanies = new Set(meta.companies.map((c) => c.id));
  const metaSchedules = new Map(meta.schedules.map((s) => [s.id, s]));
  const people = new Map(dir.tables.logins.map((l) => [String(l.id), l]));

  if (!Array.isArray(p.companies)) fail(SHAPE);
  const companyIds = new Set<string>();
  const saved = new Set<string>();
  for (const raw of p.companies as unknown[]) {
    if (isObj(raw) && raw.kind === SERVER_BACKUP_KIND) fail(SHAPE);
    const c = validateCompanyPackage(raw, { migrations: "notNewer", maxSchedules: Number.POSITIVE_INFINITY });
    if (c.packageFormat !== 2 || c.signInDetails !== true || !c.server || !c.company.id) fail("A company section of the server backup is damaged");
    if (c.server!.id !== server.id || c.server!.name !== server.name) fail("A company section of the server backup names another server");
    const id = c.company.id!;
    if (companyIds.has(id)) fail("The server backup lists one company twice");
    companyIds.add(id);
    if (!metaCompanies.has(id)) fail("A company section names a company the file's sign-ins part doesn't list");
    for (const s of c.schedules) {
      const m = metaSchedules.get(s.id!);
      if (!m) fail("A company section holds a schedule the file's sign-ins part doesn't list");
      if (m!.companyId !== id) fail("A schedule of the file is filed under another company than the sign-ins part says");
      if (saved.has(s.id!)) fail("The server backup holds one schedule twice");
      saved.add(s.id!);
    }
    for (const l of c.logins) {
      const d = people.get(l.id);
      const totp = d && d.totpEnabled === true && typeof d.totpSecret === "string" && d.totpSecret ? d.totpSecret : null;
      if (!d || !l.signIn || d.email !== l.email || d.name !== l.name || (d.passwordHash ?? null) !== l.signIn.passwordHash
        || d.mustChangePassword !== l.signIn.mustChangePassword || l.signIn.totp.enabled !== (totp !== null) || (l.signIn.totp.secret ?? null) !== totp) {
        fail("A person's sign-in details in a company section differ from the sign-ins part");
      }
    }
  }

  // Review r1 WARNING: complete, not only consistent. Every company the sign-ins part lists has its section,
  // and every schedule it lists (ready ones, deleted ones included) has its data there: nothing saved is lost.
  for (const id of metaCompanies) if (!companyIds.has(id)) fail("The server backup is missing a company's section");
  for (const id of metaSchedules.keys()) if (!saved.has(id)) fail("The server backup is missing a schedule's data");

  if (!Array.isArray(p.notIncluded)) fail(SHAPE);
  const listed = new Set<string>();
  for (const n of p.notIncluded as unknown[]) {
    if (!isObj(n) || !exactKeys(n, ["scheduleId", "companyId", "slug", "name", "status"]) || Object.values(n).some((v) => typeof v !== "string" || v.length > 200)) fail("The server backup's list of schedules without data is damaged");
    const x = n as NotIncluded;
    if (!NOT_READY.includes(x.status)) fail("The server backup's list of schedules without data is damaged");
    if (saved.has(x.scheduleId) || metaSchedules.has(x.scheduleId)) fail("A schedule is both saved and listed as not included in the server backup");
    if (listed.has(x.scheduleId)) fail("The server backup's list of schedules without data repeats one");
    listed.add(x.scheduleId);
    if (!metaCompanies.has(x.companyId) && !companyIds.has(x.companyId)) fail("The server backup lists a schedule without data in a company it doesn't have");
  }
  return p as unknown as ServerBackup;
}
