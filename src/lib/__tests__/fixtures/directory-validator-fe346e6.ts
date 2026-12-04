// VERBATIM copy of validateDirectoryPayload (and what it uses) from fe346e6 (0.671.1, the build a
// rollback returns to). Card #612 S3a: proves that build refuses a format-3 logins backup. Do not edit.
import { BackupFileError } from "@/lib/backup/format";

export const LOGIN_COLUMNS = ["id", "email", "name", "passwordHash", "totpSecret", "totpEnabled", "failedAttempts", "lockedUntil",
  "mustChangePassword", "sessionVersion", "isServerAdmin", "createdAt", "updatedAt"] as const;
const REQUIRED = ["id", "name", "totpEnabled", "failedAttempts", "mustChangePassword", "sessionVersion", "isServerAdmin", "createdAt", "updatedAt"];

export type DirectoryPayload = {
  format: 2;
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
};
export type DirectoryLink = { scheduleId: string; userId: string; loginId: string };
const LINK_KEYS = ["scheduleId", "userId", "loginId"];

const fail = (m: string): never => { throw new BackupFileError(m); };

export function validateDirectoryPayload(raw: unknown, applied: string[]): DirectoryPayload {
  const p = raw as DirectoryPayload;
  if (!p || typeof p !== "object") fail("The backup file's contents are not in the expected shape");
  if (p.kind !== "directory") fail("This is a schedule backup, not a logins backup. Restore it as a schedule backup.");
  if (p.format !== 2 || !Array.isArray(p.migrations) || !p.tables || !Array.isArray(p.tables.logins) || !p.counts) fail("The backup file's contents are not in the expected shape");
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
  return p;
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
