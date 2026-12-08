// Card #612 S2a r1 (Codex CRITICAL 2): the logins backup. Sign-in details live in the directory
// (yosched_dir.logins), shared by every schedule, and leave the server only in this file, which
// only a server administrator may download. It carries every login (those with no schedule
// access included) and who is a server administrator, so a fresh server is rebuilt exactly:
// this file first, then each schedule's backup (which holds no sign-in details) links its rows.
// The sign-in history (login_logs) is never backed up, like a schedule's.

import type { Db, SecretCodec } from "./engine";
import { BackupFileError } from "./format";
import { COMPANY_PACKAGE_REFUSAL, SCHEDULE_PACKAGE_REFUSAL, SERVER_BACKUP_KIND, SERVER_BACKUP_REFUSAL } from "./tables";
import { SCHEMA_NAME_RE } from "../directory/db-url";
import { readServerPart, restoreServerPart, validateServerPart, type ServerPart } from "./server-part";
import { lockCompanyBackupTables, readCompanyBackupPart, restoreCompanyBackupPart, validateCompanyBackupPart, type CompanyBackupPart } from "./company-backup-part";
import { readOtherServersPart, restoreOtherServersPart, validateOtherServersPart, type OtherServerEntry } from "./other-servers-part";
import { readCompanyMovesPart, restoreCompanyMovesPart, validateCompanyMovesPart, type CompanyMoveEntry } from "./company-moves-part";
import { lockAddresses, lockDirectoryMeta, readDirectoryMeta, restoreDirectoryMeta, validateDirectoryMeta, type DirectoryMeta, type MetaRestoreResult } from "./directory-meta";
export type { DirectoryMeta } from "./directory-meta";

/** Every column of yosched_dir.logins (prisma/dir/schema.prisma, model Login). */
export const LOGIN_COLUMNS = ["id", "email", "name", "passwordHash", "totpSecret", "totpEnabled", "failedAttempts", "lockedUntil",
  "mustChangePassword", "sessionVersion", "isServerAdmin", "createdAt", "updatedAt"] as const;
const REQUIRED = ["id", "name", "totpEnabled", "failedAttempts", "mustChangePassword", "sessionVersion", "isServerAdmin", "createdAt", "updatedAt"];

/** Card #612 S3a: the server's security settings (yosched_dir.server_settings). */
export type ServerSecurity = { requireTotp: boolean; deviceTrustDays: number };

export type DirectoryPayload = {
  /** 11 (card #613 slice 3a): also carries the companies frozen for a move (companyMoves).
   *  10 (card #613 slice 2): also carries the list of other servers on the Admin home (otherServers).
   *  9 (card #796): also carries each company's backup key and automatic backup settings (companyBackup),
   *  and the server part's autoChosenAt.
   *  8 (card #753): also carries the server part (this server's id and name, its backup settings).
   *  7 (card #719 slice 2b): the directory part also carries the tombstones (directory.erased). 6 (card
   *  #719): the directory part also carries the deleted flags. 5 (card #683): carries directory.
   *  4 (S4): also carries companyAdmins. 3 (S3a): carries serverSettings. 2: an older file, without
   *  them (a restore leaves them alone). */
  format: 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11;
  kind: "directory";
  appVersion: string;
  createdAt: string;
  migrations: string[];
  counts: { logins: number; links?: number };
  tables: { logins: Record<string, unknown>[] };
  /** Card #612 S2c: the ready schedules whose users rows were read, and every linked row in them.
   *  A restore sets exactly these links in those schedules. Absent in a 0.670.0 file. */
  schedules?: string[];
  links?: DirectoryLink[];
  /** Card #612 S3a: required in format 3, absent in format 2. */
  serverSettings?: ServerSecurity;
  /** Card #612 S4: every company administrator (required in format 4, absent before). */
  companyAdmins?: CompanyAdminEntry[];
  /** Card #683: the companies' and schedules' names and addresses, live and retired (required in
   *  format 5 and 6, absent before; card #719: format 6 adds the deleted flags). */
  directory?: DirectoryMeta;
  /** Card #753: the server it came from and its backup settings (required in format 8, absent before). */
  server?: ServerPart;
  /** Card #796: each company's backup key (public half) and settings (required in format 9, absent before). */
  companyBackup?: CompanyBackupPart;
  /** Card #613 slice 2: the other servers (required in format 10, absent before). */
  otherServers?: OtherServerEntry[];
  /** Card #613 slice 3a: the companies frozen for a move (required in format 11, absent before). */
  companyMoves?: CompanyMoveEntry[];
};
export type CompanyAdminEntry = { companyId: string; companySlug: string; loginId: string };
const COMPANY_ADMIN_KEYS = ["companyId", "companySlug", "loginId"];
export type DirectoryLink = { scheduleId: string; userId: string; loginId: string };
const LINK_KEYS = ["scheduleId", "userId", "loginId"];

/** Every ready schedule that has a users table, in id order (read in the caller's transaction). */
export async function readyScheduleSchemas(db: Db): Promise<{ id: string; schemaName: string }[]> {
  const rows = await db.query<{ id: string; schemaName: string }>(
    `SELECT "id", "schemaName" FROM yosched_dir."schedules"
      WHERE "status" = 'ready' AND to_regclass(format('%I."users"', "schemaName")) IS NOT NULL ORDER BY "id"`);
  return rows.filter((r) => SCHEMA_NAME_RE.test(r.schemaName) && r.schemaName !== "yosched_dir");
}

const fail = (m: string): never => { throw new BackupFileError(m); };

/** The directory's applied migrations (none recorded: an empty list). */
export async function dirMigrations(db: Db): Promise<string[]> {
  const [{ t }] = await db.query<{ t: string | null }>(`SELECT to_regclass('yosched_dir._prisma_migrations')::text AS t`);
  if (!t) return [];
  const rows = await db.query<{ m: string }>(`SELECT migration_name AS m FROM yosched_dir."_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL ORDER BY 1`);
  return rows.map((r) => r.m);
}

/** Every login, the two-factor key readable inside the (encrypted) file, so a new server with a
 *  new key can still use it. Checked exactly as a restore would check it before it is handed out. */
export async function buildDirectoryPayload(db: Db, migrations: string[], secrets: SecretCodec, meta: { appVersion: string; createdAt: string }): Promise<DirectoryPayload> {
  const cols = LOGIN_COLUMNS.map((c) => `"${c}"`).join(", ");
  const [{ rows }] = await db.query<{ rows: Record<string, unknown>[] }>(`SELECT coalesce(json_agg(x ORDER BY x."id"), '[]'::json) AS rows FROM (SELECT ${cols} FROM yosched_dir."logins") x`);
  for (const l of rows) {
    if (typeof l.totpSecret === "string" && l.totpSecret) {
      try { l.totpSecret = secrets.reveal(l.totpSecret); } catch {
        fail("A login's two-factor key can't be read with this server's key, so a backup would lose it. Nothing was saved.");
      }
    }
  }
  // Card #612 S2c: the links, so restoring this file (a safety copy included) puts every row of
  // these schedules back on the login it had. A link to a login that no longer exists is left out.
  const schedules = await readyScheduleSchemas(db);
  const links: DirectoryLink[] = [];
  for (const sc of schedules) {
    const rs = await db.query<{ u: string; l: string }>(
      `SELECT u."id" AS u, u."loginId" AS l FROM "${sc.schemaName}"."users" u JOIN yosched_dir."logins" l ON l."id" = u."loginId" ORDER BY u."id"`);
    for (const r of rs) links.push({ scheduleId: sc.id, userId: r.u, loginId: r.l });
  }
  // Card #612 S3a: the server's security settings travel with the logins (format 3).
  const serverSettings = await readServerSecurity(db);
  const companyAdmins = serverSettings ? await readCompanyAdmins(db) : null;
  const directory = companyAdmins ? await readDirectoryMeta(db) : null;
  const companyBackup = directory ? await readCompanyBackupPart(db) : null; // card #796: format 9
  const server = directory ? await readServerPart(db, { withChosen: companyBackup !== null }) : null;
  const otherServers = server && companyBackup ? await readOtherServersPart(db) : null; // card #613 slice 2: format 10
  const companyMoves = otherServers ? await readCompanyMovesPart(db) : null; // card #613 slice 3a: format 11
  const payload: DirectoryPayload = {
    format: server && companyBackup && otherServers && companyMoves ? 11 : server && companyBackup && otherServers ? 10 : server && companyBackup ? 9 : server ? 8 : directory ? 7 : companyAdmins ? 4 : serverSettings ? 3 : 2, kind: "directory", ...meta, migrations, counts: { logins: rows.length, links: links.length }, tables: { logins: rows },
    schedules: schedules.map((sc) => sc.id), links,
    ...(serverSettings ? { serverSettings } : {}),
    ...(companyAdmins ? { companyAdmins } : {}),
    ...(directory ? { directory } : {}),
    ...(server ? { server } : {}),
    ...(server && companyBackup ? { companyBackup } : {}),
    ...(server && companyBackup && otherServers ? { otherServers } : {}),
    ...(server && companyBackup && otherServers && companyMoves ? { companyMoves } : {}),
  };
  try { validateDirectoryPayload(payload, migrations); } catch (e) {
    if (e instanceof BackupFileError) fail(`This logins backup couldn't be restored, so it wasn't made: ${e.message}`);
    throw e;
  }
  return payload;
}

/** Check a decoded logins backup BEFORE anything is touched. */
export function validateDirectoryPayload(raw: unknown, applied: string[]): DirectoryPayload {
  const p = raw as DirectoryPayload;
  if (!p || typeof p !== "object") fail("The backup file's contents are not in the expected shape");
  if ((p as { kind?: unknown }).kind === "schedule-package") fail(SCHEDULE_PACKAGE_REFUSAL); // card #612 S5a
  if ((p as { kind?: unknown }).kind === "company-package") fail(COMPANY_PACKAGE_REFUSAL); // card #612 S5b
  // Card #753 E1: a server file is opened by its own validator (its directory part is a logins backup); a
  // company's safety copy belongs to that company's page.
  if ((p as { kind?: unknown }).kind === SERVER_BACKUP_KIND) fail(SERVER_BACKUP_REFUSAL);
  if ((p as { kind?: unknown }).kind === "company-safety") fail("This is a company's safety copy, not a logins backup. Restore it with Restore this company on that company's page.");
  if (p.kind !== "directory") fail("This is a schedule backup, not a logins backup. Restore it as a schedule backup.");
  if ((p.format !== 2 && p.format !== 3 && p.format !== 4 && p.format !== 5 && p.format !== 6 && p.format !== 7 && p.format !== 8 && p.format !== 9 && p.format !== 10 && p.format !== 11) || !Array.isArray(p.migrations) || !p.tables || !Array.isArray(p.tables.logins) || !p.counts) fail("The backup file's contents are not in the expected shape");
  const known = new Set(applied);
  if (p.migrations.some((m) => !known.has(m))) fail("This backup was made by a newer YoSched. Update YoSched first, then restore it.");
  const logins = p.tables.logins;
  if (p.counts.logins !== logins.length) fail("The backup's logins are incomplete");
  const allowed = new Set<string>(LOGIN_COLUMNS);
  const ids = new Set<string>();
  const emails = new Set<string>();
  for (const l of logins) {
    if (!l || typeof l !== "object" || Array.isArray(l)) fail("The backup's logins are damaged");
    for (const k of Object.keys(l)) if (!allowed.has(k)) fail(`The backup's logins have a column this YoSched doesn't know: ${k}. Nothing was changed.`);
    for (const k of LOGIN_COLUMNS) if (!(k in l)) fail("The backup's logins are damaged (a column is missing)");
    for (const k of REQUIRED) if (l[k] === null || l[k] === undefined) fail(`A login in the backup is missing ${k}`);
    if (typeof l.id !== "string" || ids.has(l.id)) fail("The backup repeats a login");
    ids.add(l.id as string);
    if (typeof l.email === "string") {
      if (emails.has(l.email)) fail(`The backup repeats the email ${l.email}`);
      emails.add(l.email);
    }
  }
  if (!logins.some((l) => l.isServerAdmin === true)) fail("The backup has no server administrator, so nobody could manage sign-ins after restoring it");
  validateLinks(p, ids);
  validateServerSecurity(p);
  validateCompanyAdmins(p, ids);
  validateDirectoryMeta(p);
  validateServerPart(p); // card #753: format 8
  validateCompanyBackupPart(p); // card #796: format 9
  validateOtherServersPart(p); // card #613 slice 2: format 10
  validateCompanyMovesPart(p); // card #613 slice 3a: format 11
  return p;
}

/** Card #612 S4: format 4 (and 5) must carry the company administrators (each login in the file, no
 *  pair twice); earlier formats must not. */
function validateCompanyAdmins(p: DirectoryPayload, loginIds: Set<string>): void {
  const has = Object.prototype.hasOwnProperty.call(p, "companyAdmins") && p.companyAdmins !== undefined;
  if (p.format < 4) {
    if (has) fail("The backup file's contents are not in the expected shape");
    return;
  }
  if (!has || !Array.isArray(p.companyAdmins)) fail("The backup's company administrators are missing");
  const pairs = new Set<string>();
  for (const a of p.companyAdmins!) {
    if (!a || typeof a !== "object" || Array.isArray(a)) fail("The backup's company administrators are damaged");
    const keys = Object.keys(a);
    if (keys.length !== COMPANY_ADMIN_KEYS.length || !COMPANY_ADMIN_KEYS.every((k) => typeof (a as Record<string, unknown>)[k] === "string")) fail("The backup's company administrators are damaged");
    if (!loginIds.has(a.loginId)) fail("The backup names a company administrator whose login it doesn't have");
    const pair = JSON.stringify([a.companyId, a.loginId]);
    if (pairs.has(pair)) fail("The backup repeats a company administrator");
    pairs.add(pair);
  }
}

/** The company administrators (logins that exist), or null where the directory has no such table yet. */
async function readCompanyAdmins(db: Db): Promise<CompanyAdminEntry[] | null> {
  const [{ t }] = await db.query<{ t: string | null }>(`SELECT to_regclass('yosched_dir."company_admins"')::text AS t`);
  if (!t) return null;
  // Card #719 slice 2b: never an erased company's (an older build's restore may have put some back).
  return db.query<CompanyAdminEntry>(`SELECT ca."companyId", c."slug" AS "companySlug", ca."loginId" FROM yosched_dir."company_admins" ca
    JOIN yosched_dir."companies" c ON c."id" = ca."companyId" AND c."status" <> 'erased' JOIN yosched_dir."logins" l ON l."id" = ca."loginId" ORDER BY ca."companyId", ca."loginId"`);
}

/** Card #612 S4: a format-4 restore makes the company administrators exactly the file's, for the
 *  companies that exist here (by id; the rest are skipped and counted). Earlier formats leave them
 *  alone: a role whose login the restore removed goes at commit (the deferred trigger on logins).
 *  In the caller's transaction, after the logins are back. */
export async function restoreCompanyAdmins(db: Db, payload: DirectoryPayload): Promise<{ skipped: number }> {
  if (payload.format < 4 || !payload.companyAdmins) return { skipped: 0 };
  await db.exec(`DELETE FROM yosched_dir."company_admins"`);
  // Card #719 slice 2b: an erased company has no administrators (a file naming some is skipped and counted).
  const known = new Set((await db.query<{ id: string }>(`SELECT "id" FROM yosched_dir."companies" WHERE "status" <> 'erased'`)).map((r) => r.id));
  const keep = payload.companyAdmins.filter((a) => known.has(a.companyId));
  if (keep.length) {
    await db.exec(`INSERT INTO yosched_dir."company_admins" ("companyId", "loginId") SELECT x."companyId", x."loginId" FROM json_to_recordset($1::json) AS x("companyId" text, "loginId" text)`,
      JSON.stringify(keep.map((a) => ({ companyId: a.companyId, loginId: a.loginId }))));
  }
  return { skipped: payload.companyAdmins.length - keep.length };
}

/** Card #612 S3a: format 3 must carry the server's security settings, exactly; format 2 must not. */
function validateServerSecurity(p: DirectoryPayload): void {
  const has = Object.prototype.hasOwnProperty.call(p, "serverSettings") && p.serverSettings !== undefined;
  if (p.format === 2) {
    if (has) fail("The backup file's contents are not in the expected shape");
    return;
  }
  const s = p.serverSettings as Record<string, unknown> | undefined;
  if (!has || !s || typeof s !== "object" || Array.isArray(s)) fail("The backup's server security settings are missing");
  const keys = Object.keys(s!).sort();
  if (keys.join() !== "deviceTrustDays,requireTotp") fail("The backup's server security settings are damaged");
  const days = s!.deviceTrustDays;
  if (typeof s!.requireTotp !== "boolean" || typeof days !== "number" || !Number.isInteger(days) || days < 1 || days > 365) {
    fail("The backup's server security settings are damaged");
  }
}

/** The server's security settings, or null where the directory has no settings table yet. */
async function readServerSecurity(db: Db): Promise<ServerSecurity | null> {
  const [{ t }] = await db.query<{ t: string | null }>(`SELECT to_regclass('yosched_dir."server_settings"')::text AS t`);
  if (!t) return null;
  const [row] = await db.query<ServerSecurity>(`SELECT "requireTotp", "deviceTrustDays" FROM yosched_dir."server_settings" WHERE "id" = 'default'`);
  return row ? { requireTotp: row.requireTotp, deviceTrustDays: row.deviceTrustDays } : null;
}

/** Card #612 S3a: a format-3 restore sets the server's security settings (their mirror writes the
 *  first schedule's copy); a format-2 file leaves them alone. In the caller's transaction. */
export async function restoreServerSecurity(db: Db, payload: DirectoryPayload): Promise<void> {
  if (payload.format < 3 || !payload.serverSettings) return; // format 3 and 4 carry them
  const n = await db.exec(`UPDATE yosched_dir."server_settings" SET "requireTotp" = $1, "deviceTrustDays" = $2, "updatedAt" = now() WHERE "id" = 'default'`,
    payload.serverSettings.requireTotp, payload.serverSettings.deviceTrustDays);
  if (n !== 1) throw new Error("Restore check failed for server_settings: no settings row");
}

/** Card #612 S2c: the schedules and links parts, both or neither (a 0.670.0 file has neither). */
function validateLinks(p: DirectoryPayload, loginIds: Set<string>): void {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(p, k) && (p as Record<string, unknown>)[k] !== undefined;
  if (!has("schedules") && !has("links")) {
    if (p.counts.links !== undefined) fail("The backup's links are incomplete");
    return;
  }
  if (!Array.isArray(p.schedules) || !Array.isArray(p.links)) fail("The backup's links are damaged");
  const schedules = new Set<string>();
  for (const s of p.schedules!) {
    if (typeof s !== "string" || schedules.has(s)) fail("The backup's list of schedules is damaged");
    schedules.add(s);
  }
  if (p.counts.links !== p.links!.length) fail("The backup's links are incomplete");
  const rows = new Set<string>();
  const perSchedule = new Set<string>();
  for (const l of p.links!) {
    if (!l || typeof l !== "object" || Array.isArray(l)) fail("The backup's links are damaged");
    const keys = Object.keys(l);
    if (keys.length !== LINK_KEYS.length || !LINK_KEYS.every((k) => typeof (l as Record<string, unknown>)[k] === "string")) fail("The backup's links are damaged");
    if (!schedules.has(l.scheduleId)) fail("The backup links a row of a schedule it doesn't list");
    if (!loginIds.has(l.loginId)) fail("The backup links a row to a login it doesn't have");
    const row = JSON.stringify([l.scheduleId, l.userId]);
    const pair = JSON.stringify([l.scheduleId, l.loginId]);
    if (rows.has(row)) fail("The backup links one row twice");
    if (perSchedule.has(pair)) fail("The backup links one login to two rows of one schedule");
    rows.add(row); perSchedule.add(pair);
  }
}

/** First-run recovery only: an empty directory takes the backup's logins. Runs in the caller's
 *  transaction; the caller has validated the payload. */
export async function restoreDirectoryFirstRun(db: Db, payload: DirectoryPayload, secrets: SecretCodec): Promise<{ logins: number; otherServersSkipped: number } & MetaRestoreResult> {
  // Card #683: the global lock order (directory schedules and companies, the addresses, then the logins).
  await lockDirectoryMeta(db);
  await lockAddresses(db);
  await db.exec(`LOCK TABLE yosched_dir."logins" IN ACCESS EXCLUSIVE MODE`);
  const [{ n }] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM yosched_dir."logins"`);
  if (n > 0) fail("This server already has logins, so a logins backup can only be restored on a fresh server.");
  await restoreServerSecurity(db, payload); // card #612 S3a: format 3 only
  // Card #753: a format-8 file also brings back the server's name, id and backup settings: a fresh install
  // restoring its own server backup becomes the same server again.
  await restoreServerPart(db, payload, { adoptId: true });
  // Card #683: a format-5 file also brings back the names and addresses of the companies and
  // schedules this server has (on a fresh server: the first company and schedule).
  const meta = await restoreDirectoryMeta(db, payload); // card #690: its counts go to the setup page
  // Card #796: a format-9 file also brings back each company's backup key and settings (for the companies
  // made so far; the rebuild adds them for each company it makes again).
  if (payload.format >= 9) { await lockCompanyBackupTables(db, "EXCLUSIVE"); await restoreCompanyBackupPart(db, payload); }
  // Card #613 slice 2: a format-10 file also brings back the list of other servers (its lock last).
  const { skipped: otherServersSkipped } = await restoreOtherServersPart(db, payload);
  // Card #613 slice 3a: a format-11 file also brings back the companies frozen for a move, by company id (the rebuild
  // makes each company again under the same id), its lock after the list's.
  await restoreCompanyMovesPart(db, payload);
  const rows = payload.tables.logins.map((l) => (typeof l.totpSecret === "string" && l.totpSecret ? { ...l, totpSecret: secrets.protect(l.totpSecret) } : l));
  if (!rows.length) return { logins: 0, ...meta, otherServersSkipped };
  const cols = Object.keys(rows[0]).map((c) => `"${c.replace(/"/g, "")}"`).join(", ");
  for (let i = 0; i < rows.length; i += 500) {
    await db.exec(`INSERT INTO yosched_dir."logins" (${cols}) SELECT ${cols} FROM json_populate_recordset(NULL::yosched_dir."logins", $1::json)`, JSON.stringify(rows.slice(i, i + 500)));
  }
  await restoreCompanyAdmins(db, payload); // card #612 S4: format 4 only
  return { logins: rows.length, ...meta, otherServersSkipped };
}
