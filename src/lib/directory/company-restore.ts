// Card #753 slice D2: restore a company IN PLACE from its own backup (a format-2 company package of this
// company, made on this server), with a complete safety copy first; or put the company back from that safety
// copy (a "company-safety" file), which is the same restore from another source.
//
// Who: a Server Admin, or an administrator of this company (checked before the file is read, before each
// step, and inside the directory transaction). Sign-in details are written only when the restorer is a
// Server Admin, and only to logins that belong to this company alone (login-scope.ts): a shared login is
// left exactly as it is.
//
// Order (erase's order, so neither waits on the other while holding a later lock):
//   process: withRestoreFence ("@directory" exclusive, then every ready schedule's gate, id order; deleted
//     schedules are ready rows, so they are fenced too) -> on the restore's own connection, the provisioning
//     lock (60 s, else busy) -> the check -> the company-safety file (written whole and synced) -> the
//     directory transaction -> each schedule (its own restore transaction, address order) -> the final
//     transaction (a safety-file replay: schedules deleted as they were, logins it made removed).
// A schedule is its own storage area, so the restore is not one transaction across schedules: the check
// makes a failure part-way an I/O or database fault, and the safety file then puts everything back.

import path from "node:path";
import type { Client } from "pg";
import { decodeBackup, encodeBackup, BackupConflictError, BackupFileError, MAX_FILE_BYTES } from "@/lib/backup/format";
import { encrypt, decrypt } from "@/lib/crypto";
import { backupRoot } from "@/lib/backup/root";
import { planSafetyPrune } from "@/lib/backup/auto";
import { cleanPartials, listBackupFolder, removeFiles, writeAtomic } from "@/lib/backup/files";
import { appliedMigrations, readCatalog } from "@/lib/backup/engine";
import { validatePayload, type BackupPayload } from "@/lib/backup/tables";
import { asDbOf, restoreBackup, snapshotPayload } from "@/lib/backup/service";
import { SERVER_ID_RE } from "@/lib/backup/server-part";
import { prisma } from "@/lib/prisma";
import { runInSchedule } from "@/lib/schedule-context";
import { withRestoreFence } from "@/lib/write-gate";
import { dirPrisma } from "./client";
import { CAN_MANAGE_COMPANY_SQL, NotCompanyAdminError } from "./company-admin";
import { COMPANY_PACKAGE_KIND, validateCompanyPackage, type CompanyPackage } from "./company-package";
import { assertSchemaName } from "./db-url";
import { recheckActor, assertAdminRemains } from "./delete";
import { CompanyDeletedError } from "./deleted-errors";
import { NotServerAdminError, SessionEndedError, type ActorClaims } from "./dir-write";
import { sharedLogins, referencedLogins, type LoginUse } from "./login-scope";
import { fillFromPackage, mapPackageLogins } from "./schedule-package";
import { checkScheduleInput } from "./schedule-input";
import {
  assertFirstRunClosed, dropFailedProvisioning, FIRST_RUN_LOCK_SQL, lockProvisioning, makeScheduleSchema, newScheduleId,
  provisioningClient, unlockProvisioning, SlugTakenError,
} from "./provision";
import { forgetScheduleList, listSchedules } from "./schedules";
import { SCHEDULE_MIGRATIONS } from "./schedule-migrations.generated";
import { refuseIfCompanyMoving } from "./company-moves";

export const COMPANY_SAFETY_KIND = "company-safety";
export const COMPANY_SAFETY_FORMAT = 1;

export const WRONG_COMPANY = "This file is from another company (or another server). Import it as a new company instead.";
export const OLD_FORMAT = "This company backup was made by an older YoSched and doesn't say which company and server it came from. Import it as a new company instead.";
export const RESTORE_BUSY = "Another change to schedules is running. Try again in a minute.";
export const RESTORE_CHANGED = "The company's schedules changed while restoring it. Nothing was changed: try again.";
export const CHOOSE_ERASED = "Choose a new address for each erased schedule, or leave it out.";
export const NO_COMPANY = "Choose a company.";

/** The directory transaction's statements, in order (shared with the lock-order harness,
 *  src/lib/__tests__/lock-order-612.test.ts): erase's and the company delete's order, then the logins. */
export const COMPANY_RESTORE_SQL = {
  lockSchedules: `LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`,
  lockCompanies: `LOCK TABLE yosched_dir."companies" IN ROW EXCLUSIVE MODE`,
  companyForUpdate: `SELECT "name", "status", "deletedAt" FROM yosched_dir."companies" WHERE "id" = $1 FOR UPDATE`,
  schedulesForUpdate: `SELECT "id", "slug", "name", "schemaName", "status", "deletedAt", "deletedWithCompany", "erasedAt"
    FROM yosched_dir."schedules" WHERE "companyId" = $1 ORDER BY "id" FOR UPDATE`,
  mayManage: `${CAN_MANAGE_COMPANY_SQL} FOR KEY SHARE OF l`,
  renameCompany: `UPDATE yosched_dir."companies" SET "name" = $2, "updatedAt" = now() WHERE "id" = $1`,
  undelete: `UPDATE yosched_dir."schedules" SET "deletedAt" = NULL, "deletedWithCompany" = false, "updatedAt" = now() WHERE "id" = ANY($1::text[])`,
  loginsForUpdate: `SELECT "id", "sessionVersion", "totpSecret", "totpEnabled", "passwordHash", "name", "mustChangePassword" FROM yosched_dir."logins" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`,
  updateLogin: `UPDATE yosched_dir."logins" SET "name" = $2, "passwordHash" = $3, "totpSecret" = $4, "totpEnabled" = $5, "mustChangePassword" = $6,
    "sessionVersion" = $7, "updatedAt" = now() WHERE "id" = $1`,
  insertLogin: `INSERT INTO yosched_dir."logins" ("id", "email", "name", "passwordHash", "totpSecret", "totpEnabled", "mustChangePassword", "isServerAdmin", "sessionVersion", "updatedAt")
    VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8, now())`,
  /** A replay: the saved row's lockout and creation time come back too. */
  updateLoginReplay: `UPDATE yosched_dir."logins" SET "name" = $2, "passwordHash" = $3, "totpSecret" = $4, "totpEnabled" = $5, "mustChangePassword" = $6,
    "sessionVersion" = $7, "failedAttempts" = $8, "lockedUntil" = $9::timestamptz, "updatedAt" = now() WHERE "id" = $1`,
  insertLoginReplay: `INSERT INTO yosched_dir."logins" ("id", "email", "name", "passwordHash", "totpSecret", "totpEnabled", "mustChangePassword", "isServerAdmin", "sessionVersion",
    "failedAttempts", "lockedUntil", "createdAt", "updatedAt")
    VALUES ($1, $2, $3, $4, $5, $6, $7, false, $8, $9, $10::timestamptz, COALESCE($11::timestamptz, now()), now())`,
  adminLogins: `SELECT "id" FROM yosched_dir."logins" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR KEY SHARE`,
  deleteAdmins: `DELETE FROM yosched_dir."company_admins" WHERE "companyId" = $1`,
  deleteAdminsExcept: `DELETE FROM yosched_dir."company_admins" WHERE "companyId" = $1 AND NOT ("loginId" = ANY($2::text[]))`,
  insertAdmin: `INSERT INTO yosched_dir."company_admins" ("companyId", "loginId", "createdBy") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
  insertAdminRow: `INSERT INTO yosched_dir."company_admins" SELECT * FROM json_populate_record(NULL::yosched_dir."company_admins", $1::json)`,
} as const;

/** A refusal with the status the API answers and the sentence the page shows. */
export class CompanyRestoreError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "CompanyRestoreError"; }
}
/** A failure after the directory transaction committed: some schedules were restored, and the safety copy
 *  puts everything back. */
export class CompanyRestorePartialError extends Error {
  constructor(readonly restored: string[], readonly failed: string, readonly safetyFile: string, cause: string) {
    super(`The restore stopped part way: ${restored.length ? `${restored.join(", ")} ${restored.length === 1 ? "was" : "were"} restored, then ` : ""}`
      + `${failed} failed (${cause}). The safety copy "${safetyFile}" puts the company back as it was before this restore: restore it on this page.`);
    this.name = "CompanyRestorePartialError";
  }
}

// --- The safety file ---

/** A schedule row as the safety copy keeps it (every column a restore or a replay can change, plus who it is). */
export type SafetyScheduleRow = { id: string; slug: string; name: string; status: string; deletedAt: string | null; deletedWithCompany: boolean; erasedAt: string | null };
/** A login row as the safety copy keeps it: every column, the two-factor key readable (inside the encrypted file). */
export type SafetyLogin = Record<string, unknown> & { id: string; email: string | null; name: string };
export type CompanySafety = {
  kind: typeof COMPANY_SAFETY_KIND;
  safetyFormat: 1;
  appVersion: string;
  createdAt: string;
  server: { id: string };
  /** The company row (name, slug, status, deletedAt). */
  company: { id: string; slug: string; name: string; status: string; deletedAt: string | null };
  /** Every company_admins row of the company, every column. */
  companyAdmins: Record<string, unknown>[];
  /** Every schedule row of the company, deleted and erased ones included. */
  schedules: SafetyScheduleRow[];
  /** The full data of every schedule the restore replaces, brings back or moves to Deleted. */
  snapshots: { scheduleId: string; payload: BackupPayload }[];
  /** True when a Server Admin restored: then `logins` holds every login the restore may write. */
  signInDetails: boolean;
  logins: SafetyLogin[];
  /** The logins the restore made (ids fixed before any write). Recovery removes only these, by id. */
  created: { id: string; email: string }[];
};

const SAFETY_SHAPE = "The company safety copy's contents are not in the expected shape";
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).length === keys.length && keys.every((k) => k in o);
const ID_RE = /^[a-z0-9]{1,64}$/;
const fail = (m: string): never => { throw new BackupFileError(m); };
const isoOrNull = (v: unknown) => v === null || (typeof v === "string" && !Number.isNaN(Date.parse(v)));

/** Check a decoded company-safety file's shape (its schedules' data is checked against each schedule here). */
export function validateCompanySafety(raw: unknown): CompanySafety {
  if (!isObj(raw) || raw.kind !== COMPANY_SAFETY_KIND) fail(SAFETY_SHAPE);
  const p = raw as Record<string, unknown>;
  if (typeof p.safetyFormat === "number" && p.safetyFormat > COMPANY_SAFETY_FORMAT) throw new BackupConflictError("This safety copy was made by a newer YoSched. Update this server first.");
  if (p.safetyFormat !== 1) fail(SAFETY_SHAPE);
  if (!exactKeys(p, ["kind", "safetyFormat", "appVersion", "createdAt", "server", "company", "companyAdmins", "schedules", "snapshots", "signInDetails", "logins", "created"])) fail(SAFETY_SHAPE);
  if (typeof p.appVersion !== "string" || typeof p.createdAt !== "string" || typeof p.signInDetails !== "boolean") fail(SAFETY_SHAPE);
  if (!isObj(p.server) || typeof p.server.id !== "string" || !SERVER_ID_RE.test(p.server.id)) fail(SAFETY_SHAPE);
  const c = p.company;
  if (!isObj(c) || typeof c.id !== "string" || !ID_RE.test(c.id) || typeof c.slug !== "string" || typeof c.name !== "string" || typeof c.status !== "string" || !isoOrNull(c.deletedAt)) fail(SAFETY_SHAPE);
  if (!Array.isArray(p.companyAdmins) || p.companyAdmins.some((a) => !isObj(a) || typeof a.loginId !== "string" || a.companyId !== (c as { id: string }).id)) fail(SAFETY_SHAPE);
  if (!Array.isArray(p.schedules)) fail(SAFETY_SHAPE);
  const ids = new Set<string>();
  for (const s of p.schedules as unknown[]) {
    if (!isObj(s) || typeof s.id !== "string" || !ID_RE.test(s.id) || typeof s.slug !== "string" || typeof s.name !== "string" || typeof s.status !== "string"
      || !isoOrNull(s.deletedAt) || typeof s.deletedWithCompany !== "boolean" || !isoOrNull(s.erasedAt) || ids.has(s.id)) fail(SAFETY_SHAPE);
    ids.add((s as { id: string }).id);
  }
  if (!Array.isArray(p.snapshots)) fail(SAFETY_SHAPE);
  const snapped = new Set<string>();
  for (const s of p.snapshots as unknown[]) {
    if (!isObj(s) || typeof s.scheduleId !== "string" || !ids.has(s.scheduleId) || snapped.has(s.scheduleId) || !isObj(s.payload) || !isObj(s.payload.tables)) fail(SAFETY_SHAPE);
    snapped.add((s as { scheduleId: string }).scheduleId);
  }
  if (!Array.isArray(p.logins) || p.logins.some((l) => !isObj(l) || typeof l.id !== "string" || typeof l.name !== "string" || (l.email !== null && typeof l.email !== "string"))) fail(SAFETY_SHAPE);
  if (!p.signInDetails && (p.logins as unknown[]).length) fail(SAFETY_SHAPE);
  if (!Array.isArray(p.created) || p.created.some((l) => !isObj(l) || typeof l.id !== "string" || typeof l.email !== "string")) fail(SAFETY_SHAPE);
  return p as unknown as CompanySafety;
}

/** The company's safety folder (made on first use). */
export function companySafetyDir(companyId: string): string {
  if (!ID_RE.test(companyId)) throw new Error("not a company id");
  return path.join(backupRoot(), "companies", companyId);
}

const SAFETY_NAME_RE = /^pre-restore-[0-9TZ-]+\.yosched-backup$/;
export type SavedSafety = { name: string; bytes: number; modifiedAt: string };

/** The company's safety copies on this server, newest first. */
export async function listCompanySafety(companyId: string): Promise<SavedSafety[]> {
  const { stat } = await import("node:fs/promises");
  const dir = companySafetyDir(companyId);
  const out: SavedSafety[] = [];
  for (const name of (await listBackupFolder(dir)).filter((n) => SAFETY_NAME_RE.test(n))) {
    try { const st = await stat(path.join(dir, name)); out.push({ name, bytes: st.size, modifiedAt: st.mtime.toISOString() }); } catch { /* removed meanwhile */ }
  }
  return out.sort((a, b) => b.name.localeCompare(a.name));
}

/** One listed safety copy's bytes (a plain listed name only; bounded by the restore's file limit). */
export async function readCompanySafety(companyId: string, name: string): Promise<Buffer> {
  if (!SAFETY_NAME_RE.test(name)) throw new CompanyRestoreError("That safety copy isn't there.", 404);
  const { readFile, stat } = await import("node:fs/promises");
  const file = path.join(companySafetyDir(companyId), name);
  try {
    if ((await stat(file)).size > MAX_FILE_BYTES) throw new CompanyRestoreError("The file is too large", 413);
    return await readFile(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new CompanyRestoreError("That safety copy isn't there.", 404);
    throw e;
  }
}

// --- The plan: what a restore will do, decided before anything is written ---

type ScheduleNow = { id: string; slug: string; name: string; schemaName: string; status: string; deletedAt: Date | null; deletedWithCompany: boolean; erasedAt: Date | null };
type Replace = { id: string; slug: string; name: string; schemaName: string; payload: BackupPayload; undelete: boolean };
type Remake = { fromId: string; oldSlug: string; slug: string; name: string; payload: BackupPayload; target: Map<string, string> };
type LoginWrite = { id: string; email: string | null; name: string; passwordHash: string | null; totpSecret: string | null; totpEnabled: boolean; mustChangePassword: boolean;
  /** A replay: the file's own session version (the row gets max(current, this) + 1). */
  fileSessionVersion: number | null;
  /** A replay: the saved row's other fields, put back as they were (a package restore leaves them). */
  saved: SavedLoginState | null };
type SavedLoginState = { failedAttempts: number; lockedUntil: string | null; createdAt: string | null };

/** The lockout and creation time of a saved login row (a field that can't be read: the column's default). */
function savedState(l: SafetyLogin): SavedLoginState {
  const when = (v: unknown): string | null => {
    if (typeof v !== "string" && !(v instanceof Date)) return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };
  const n = Number(l.failedAttempts);
  return { failedAttempts: Number.isInteger(n) && n >= 0 ? n : 0, lockedUntil: when(l.lockedUntil), createdAt: when(l.createdAt) };
}
type LoginInsert = LoginWrite & { email: string };

/** Per erased schedule (by its id in the file): a new address, or left out. */
export type ErasedChoice = { slug: string } | { leave: true };

export type RestorePlan = {
  source: "package" | "safety";
  companyId: string;
  companyName: string;
  restorer: { loginId: string; isServerAdmin: boolean };
  credentials: boolean;
  replace: Replace[];
  remake: Remake[];
  leftOut: string[];
  /** Erased schedules still waiting for a choice (the restore refuses while any is left). */
  erased: { id: string; slug: string; name: string; suggested: string }[];
  /** Schedules made since the backup, left as they are (a package restore). */
  left: { slug: string; name: string }[];
  /** A replay: schedule ids whose deletedAt goes back to the file's, and ones moved to Deleted. */
  finalDeleted: { id: string; deletedAt: string | null; deletedWithCompany: boolean }[];
  moveToDeleted: { id: string; slug: string }[];
  /** The company administrators after the restore: package → login ids here; replay → the file's rows. */
  admins: { loginId: string; row: Record<string, unknown> | null }[];
  adminsNotHere: { email: string | null; name: string }[];
  writes: LoginWrite[];
  inserts: LoginInsert[];
  /** A replay: the created ids its file recorded (removed at the end when unused). */
  removeCreated: { id: string; email: string }[];
  unchanged: { email: string | null; name: string; reason: string }[];
  missing: { email: string | null; name: string; reason: string }[];
};

const q = <T extends Record<string, unknown>>(c: Pick<Client, "query">, sql: string, p: unknown[] = []) => c.query<T>(sql, p).then((r) => r.rows);

async function thisServerId(c: Pick<Client, "query">): Promise<string | null> {
  return (await q<{ id: string }>(c, `SELECT "serverId" AS id FROM yosched_dir."server_settings" WHERE "id" = 'default'`))[0]?.id ?? null;
}

async function companySchedules(c: Pick<Client, "query">, companyId: string, lock = false): Promise<ScheduleNow[]> {
  return q<ScheduleNow>(c, `SELECT "id", "slug", "name", "schemaName", "status", "deletedAt", "deletedWithCompany", "erasedAt"
    FROM yosched_dir."schedules" WHERE "companyId" = $1 ORDER BY "id"${lock ? " FOR UPDATE" : ""}`, [companyId]);
}

/** Is this address free in the company (never used: live or retired)? */
async function addressFree(c: Pick<Client, "query">, companyId: string, slug: string): Promise<boolean> {
  const rows = await q(c, `SELECT 1 FROM yosched_dir."schedules" WHERE "companyId" = $1 AND "slug" = $2
    UNION ALL SELECT 1 FROM yosched_dir."schedule_addresses" WHERE "companyId" = $1 AND "slug" = $2`, [companyId, slug]);
  return rows.length === 0;
}

/** Check a schedule's data against that schedule's own tables and migrations (changing nothing). */
async function checkAgainst(ref: { id: string; schemaName: string }, payload: BackupPayload): Promise<void> {
  await runInSchedule(ref, () => prisma.$transaction(async (tx) => {
    const db = asDbOf(tx);
    validatePayload(payload, await readCatalog(db), await appliedMigrations(db));
  }));
}

const readable = (stored: unknown): string | null => {
  if (typeof stored !== "string" || !stored) return null;
  try { return decrypt(stored); } catch { throw new CompanyRestoreError("A person's two-factor key can't be read with this server's key. Nothing was changed.", 500); }
};
const protect = (plain: string | null): string | null => {
  if (!plain) return null;
  try { return encrypt(plain); } catch { throw new BackupConflictError("This server can't protect two-factor keys (its key is not set up). Nothing was changed."); }
};

/** Remap a package schedule's links to the logins here; a row left unlinked is made inactive (as an import does). */
function remapPayload(payload: BackupPayload, target: Map<string, string>): BackupPayload {
  const users = (payload.tables.users ?? []).map((u) => {
    const to = typeof u.loginId === "string" ? target.get(u.loginId) ?? null : null;
    return to ? { ...u, loginId: to } : { ...u, loginId: null, isActive: false };
  });
  return { ...payload, tables: { ...payload.tables, users } };
}

/** A company package never carries the SMTP password (a secret of the server; the export clears it and turns
 *  the mail off). Restoring in place, the schedule keeps its own: where the file's row has none and the row
 *  here has one, the password and the on/off stay as they are here. */
function keepMailPassword(payload: BackupPayload, here: { id: string; password: string | null; enabled: boolean }[]): BackupPayload {
  const byId = new Map(here.filter((r) => r.password).map((r) => [r.id, r]));
  if (!byId.size || !payload.tables.email_settings) return payload;
  const email_settings = payload.tables.email_settings.map((r) => {
    const mine = byId.get(String(r.id));
    return mine && !r.password ? { ...r, password: mine.password, enabled: mine.enabled } : r;
  });
  return { ...payload, tables: { ...payload.tables, email_settings } };
}

function chooseErased(plan: RestorePlan, s: { id: string; slug: string; name: string }, payload: BackupPayload, target: Map<string, string>, choices: Record<string, ErasedChoice>): void {
  const choice = choices[s.id];
  if (choice && "leave" in choice && choice.leave === true) { plan.leftOut.push(s.slug); return; }
  if (choice && "slug" in choice) { plan.remake.push({ fromId: s.id, oldSlug: s.slug, slug: choice.slug, name: s.name, payload, target }); return; }
  plan.erased.push({ id: s.id, slug: s.slug, name: s.name, suggested: `${s.slug}-restored`.slice(0, 60) });
}

/** The plan of a package restore. */
async function planFromPackage(c: Client, pkg: CompanyPackage, companyId: string, restorer: RestorePlan["restorer"], choices: Record<string, ErasedChoice>): Promise<RestorePlan> {
  const credentials = restorer.isServerAdmin && pkg.signInDetails === true;
  const plan = emptyPlan("package", companyId, pkg.company.name, restorer, credentials);
  const { target, notLinked } = await mapPackageLogins(pkg.logins, true, restorer.loginId);

  // The people: write (company-only logins, a Server Admin restoring a file with sign-in details), re-add
  // (no login here), or leave and say why.
  const matched = [...target.values()];
  const shared = credentials ? await sharedLogins(c, companyId, matched) : new Map<string, LoginUse>();
  for (const l of pkg.logins) {
    const here = target.get(l.id);
    if (here) {
      if (!credentials) continue;
      const use = shared.get(here);
      if (use) { plan.unchanged.push({ email: l.email, name: l.name, reason: `shared: ${use}` }); continue; }
      plan.writes.push({ id: here, email: l.email, name: l.name, passwordHash: l.signIn!.passwordHash, totpSecret: l.signIn!.totp.enabled ? l.signIn!.totp.secret : null,
        totpEnabled: l.signIn!.totp.enabled, mustChangePassword: l.signIn!.mustChangePassword, fileSessionVersion: null, saved: null });
      continue;
    }
    const why = notLinked.get(l.id)?.reason ?? "no login here";
    if (credentials && why === "no login here" && l.email !== null && l.signIn) {
      // Card #753 D2 r3: the id is fixed NOW and written to the safety copy before anything is made.
      const id = newScheduleId();
      plan.inserts.push({ id, email: l.email, name: l.name, passwordHash: l.signIn.passwordHash, totpSecret: l.signIn.totp.enabled ? l.signIn.totp.secret : null,
        totpEnabled: l.signIn.totp.enabled, mustChangePassword: l.signIn.mustChangePassword, fileSessionVersion: null, saved: null });
      target.set(l.id, id);
      continue;
    }
    plan.missing.push({ email: l.email, name: l.name, reason: why === "no login here" ? "no login here: a Server Admin can restore it" : why });
  }

  const byId = new Map(pkg.logins.map((l) => [l.id, l]));
  for (const a of pkg.companyAdmins) {
    const to = target.get(a);
    if (to) { if (!plan.admins.some((x) => x.loginId === to)) plan.admins.push({ loginId: to, row: null }); } else { const l = byId.get(a)!; plan.adminsNotHere.push({ email: l.email, name: l.name }); }
  }
  // A Company Admin never locks themself out.
  if (!restorer.isServerAdmin && !plan.admins.some((x) => x.loginId === restorer.loginId)) plan.admins.push({ loginId: restorer.loginId, row: null });

  const now = await companySchedules(c, companyId);
  const nowById = new Map(now.map((s) => [s.id, s]));
  const inFile = new Set<string>();
  for (const s of pkg.schedules) {
    const id = s.id!;
    inFile.add(id);
    const row = nowById.get(id);
    if (row && row.status === "ready") {
      const mail = await q<{ id: string; password: string | null; enabled: boolean }>(c, `SELECT "id", "password", "enabled" FROM "${assertSchemaName(row.schemaName)}"."email_settings"`);
      plan.replace.push({ id, slug: row.slug, name: row.name, schemaName: row.schemaName, payload: keepMailPassword(remapPayload(s.backup, target), mail), undelete: row.deletedAt !== null });
    } else if (!row || row.status === "erased") {
      chooseErased(plan, { id, slug: s.slug, name: s.name }, s.backup, target, choices);
    } else {
      throw new CompanyRestoreError(`The schedule "${row.name}" is being made or rebuilt. Finish that first, then restore.`, 409);
    }
  }
  for (const s of now) if (!inFile.has(s.id) && s.status !== "erased") plan.left.push({ slug: s.slug, name: s.name });
  return plan;
}

/** The plan of a safety-file replay: everything back to the file's state. */
async function planFromSafety(c: Client, f: CompanySafety, companyId: string, restorer: RestorePlan["restorer"], choices: Record<string, ErasedChoice>): Promise<RestorePlan> {
  const credentials = restorer.isServerAdmin && f.signInDetails;
  const plan = emptyPlan("safety", companyId, f.company.name, restorer, credentials);
  const present = new Map((await q<{ id: string; email: string | null; isServerAdmin: boolean }>(c,
    `SELECT "id", "email", "isServerAdmin" FROM yosched_dir."logins" WHERE "id" = ANY($1::text[])`,
    [[...f.logins.map((l) => l.id), ...f.created.map((l) => l.id), ...f.companyAdmins.map((a) => String(a.loginId))]])).map((r) => [r.id, r]));

  if (credentials) {
    const shared = await sharedLogins(c, companyId, f.logins.map((l) => l.id).filter((id) => present.has(id)));
    for (const l of f.logins) {
      const w: LoginWrite = { id: l.id, email: l.email, name: l.name, passwordHash: (l.passwordHash as string | null) ?? null,
        totpSecret: (l.totpEnabled === true && typeof l.totpSecret === "string") ? l.totpSecret : null, totpEnabled: l.totpEnabled === true && typeof l.totpSecret === "string",
        mustChangePassword: l.mustChangePassword === true, fileSessionVersion: Number(l.sessionVersion) || 0, saved: savedState(l) };
      if (present.has(l.id)) {
        const use = shared.get(l.id);
        if (use) plan.unchanged.push({ email: l.email, name: l.name, reason: `shared: ${use}` }); else plan.writes.push(w);
      } else if (l.email !== null) {
        // Gone since: back with its own recorded id, when that id and its email are both free.
        const taken = (await q(c, `SELECT 1 FROM yosched_dir."logins" WHERE "id" = $1 OR "email" = $2`, [l.id, l.email])).length > 0;
        if (taken) plan.missing.push({ email: l.email, name: l.name, reason: "its address is used by another login now" });
        else plan.inserts.push({ ...w, email: l.email });
      }
    }
    for (const cr of f.created) if (present.has(cr.id)) plan.removeCreated.push(cr);
  } else {
    for (const cr of f.created) if (present.has(cr.id)) plan.unchanged.push({ email: cr.email, name: cr.email, reason: "made by the restore: a Server Admin can remove it" });
  }

  for (const a of f.companyAdmins) {
    const id = String(a.loginId);
    if (present.has(id) || plan.inserts.some((l) => l.id === id)) plan.admins.push({ loginId: id, row: a });
    else plan.adminsNotHere.push({ email: null, name: id });
  }
  if (!restorer.isServerAdmin && !plan.admins.some((x) => x.loginId === restorer.loginId)) plan.admins.push({ loginId: restorer.loginId, row: null });

  const now = await companySchedules(c, companyId);
  const nowById = new Map(now.map((s) => [s.id, s]));
  const snap = new Map(f.snapshots.map((s) => [s.scheduleId, s.payload]));
  const fileRows = new Map(f.schedules.map((s) => [s.id, s]));
  for (const s of f.schedules) {
    const row = nowById.get(s.id);
    const payload = snap.get(s.id);
    if (!row || row.status === "erased") {
      if (payload && s.status !== "erased") {
        // The identity map: the file's links are this server's own logins.
        const target = new Map<string, string>();
        for (const u of payload.tables.users ?? []) if (typeof u.loginId === "string") target.set(u.loginId, u.loginId);
        chooseErased(plan, { id: s.id, slug: s.slug, name: s.name }, payload, target, choices);
      }
      continue;
    }
    if (row.status !== "ready") throw new CompanyRestoreError(`The schedule "${row.name}" is being made or rebuilt. Finish that first, then restore.`, 409);
    if (payload) plan.replace.push({ id: s.id, slug: row.slug, name: row.name, schemaName: row.schemaName, payload, undelete: row.deletedAt !== null });
    plan.finalDeleted.push({ id: s.id, deletedAt: s.deletedAt, deletedWithCompany: s.deletedWithCompany });
  }
  for (const s of now) {
    if (s.status === "erased" || fileRows.has(s.id)) continue;
    if (s.status !== "ready") throw new CompanyRestoreError(`The schedule "${s.name}" is being made or rebuilt. Finish that first, then restore.`, 409);
    plan.moveToDeleted.push({ id: s.id, slug: s.slug });
  }
  return plan;
}

function emptyPlan(source: RestorePlan["source"], companyId: string, companyName: string, restorer: RestorePlan["restorer"], credentials: boolean): RestorePlan {
  return { source, companyId, companyName, restorer, credentials, replace: [], remake: [], leftOut: [], erased: [], left: [], finalDeleted: [], moveToDeleted: [],
    admins: [], adminsNotHere: [], writes: [], inserts: [], removeCreated: [], unchanged: [], missing: [] };
}

/** Decode a file and decide what restoring it would do (nothing is written). The company must be active and
 *  not deleted; the file must be this company's, from this server. */
async function makePlan(c: Client, o: { companyId: string; decoded: unknown; restorer: RestorePlan["restorer"]; choices: Record<string, ErasedChoice> }): Promise<RestorePlan> {
  const co = (await q<{ status: string; deletedAt: Date | null }>(c, `SELECT "status", "deletedAt" FROM yosched_dir."companies" WHERE "id" = $1`, [o.companyId]))[0];
  if (!co || co.status !== "active") throw new CompanyRestoreError(NO_COMPANY, 400);
  if (co.deletedAt) throw new CompanyDeletedError();
  const server = await thisServerId(c);
  const raw = o.decoded as { kind?: unknown } | null;
  let plan: RestorePlan;
  if (raw && typeof raw === "object" && raw.kind === COMPANY_SAFETY_KIND) {
    const f = validateCompanySafety(raw);
    if (f.company.id !== o.companyId || f.server.id !== server) throw new CompanyRestoreError(WRONG_COMPANY, 409);
    plan = await planFromSafety(c, f, o.companyId, o.restorer, o.choices);
  } else {
    if (raw && typeof raw === "object" && raw.kind === COMPANY_PACKAGE_KIND && (raw as { packageFormat?: unknown }).packageFormat === 1) throw new CompanyRestoreError(OLD_FORMAT, 409);
    // Card #753 E1: a restore IN PLACE takes data made by this build or an older one (as a schedule's own backup
    // restores); each schedule's data is checked against its own tables below (checkAgainst) before any write.
    const pkg = validateCompanyPackage(raw, { migrations: "notNewer", maxSchedules: Number.POSITIVE_INFINITY });
    if (pkg.packageFormat !== 2) throw new CompanyRestoreError(OLD_FORMAT, 409);
    if (pkg.company.id !== o.companyId || !pkg.server || pkg.server.id !== server) throw new CompanyRestoreError(WRONG_COMPANY, 409);
    plan = await planFromPackage(c, pkg, o.companyId, o.restorer, o.choices);
  }
  // Every new address, and every schedule's data against that schedule's own tables, before anything is written.
  const chosen = new Set<string>();
  for (const r of plan.remake) {
    const checked = checkScheduleInput({ name: r.name, slug: r.slug });
    if ("error" in checked || checked.slug !== r.slug) throw new CompanyRestoreError(`"${r.slug}" can't be used as an address: ${"error" in checked ? checked.error : "use lowercase letters, digits and hyphens"}`, 400);
    if (chosen.has(r.slug) || !(await addressFree(c, o.companyId, r.slug))) throw new CompanyRestoreError(`The address "${r.slug}" is taken or was used before in this company. Choose another.`, 409);
    chosen.add(r.slug);
  }
  for (const r of plan.replace) await checkAgainst({ id: r.id, schemaName: r.schemaName }, r.payload);
  // A schedule made again gets this build's tables: its data must be of exactly this build's migrations.
  const want = SCHEDULE_MIGRATIONS.map((m) => m.name);
  for (const r of plan.remake) {
    if (r.payload.migrations.length !== want.length || r.payload.migrations.some((m, i) => m !== want[i])) {
      throw new CompanyRestoreError(`The schedule "${r.name}" in this file was made by another YoSched version, so it can't be made again here.`, 409);
    }
  }
  // ...and its data against this build's tables: any ready schedule here has them (every schedule is migrated
  // with the build), so its catalog stands in for the new schedule's. None ready: refused, not skipped.
  if (plan.remake.length) {
    const ref = (await q<{ id: string; schemaName: string }>(c, `SELECT "id", "schemaName" FROM yosched_dir."schedules" WHERE "status" = 'ready' ORDER BY "id" LIMIT 1`))[0];
    if (!ref) throw new CompanyRestoreError("No schedule on this server can be used to check the data of the schedules to make again. Nothing was changed.", 409);
    for (const r of plan.remake) await checkAgainst(ref, r.payload);
  }
  return plan;
}

// --- The summary a check (and a restore) answers ---

export type RestoreSummary = {
  kind: "package" | "safety";
  companyName: string;
  replaced: string[]; broughtBack: string[]; remade: { slug: string; from: string }[]; leftOut: string[];
  erased: { id: string; slug: string; name: string; suggested: string }[];
  left: { slug: string; name: string }[]; movedToDeleted: string[];
  admins: number; adminsNotHere: { email: string | null; name: string }[];
  signInDetails: boolean;
  reAdded: string[]; updated: string[]; unchanged: { email: string | null; name: string; reason: string }[]; missing: { email: string | null; name: string; reason: string }[];
  removed: string[]; kept: { email: string; reason: string }[];
};

function summaryOf(plan: RestorePlan): RestoreSummary {
  return {
    kind: plan.source, companyName: plan.companyName,
    replaced: plan.replace.filter((r) => !r.undelete).map((r) => r.slug), broughtBack: plan.replace.filter((r) => r.undelete).map((r) => r.slug),
    remade: plan.remake.map((r) => ({ slug: r.slug, from: r.oldSlug })), leftOut: plan.leftOut, erased: plan.erased, left: plan.left,
    movedToDeleted: plan.moveToDeleted.map((s) => s.slug), admins: plan.admins.length, adminsNotHere: plan.adminsNotHere, signInDetails: plan.credentials,
    reAdded: plan.inserts.map((l) => l.email), updated: plan.writes.map((l) => l.email ?? l.name), unchanged: plan.unchanged, missing: plan.missing,
    removed: plan.removeCreated.map((l) => l.email), kept: [],
  };
}

// --- Authority ---

/** May this login restore this company now (a Server Admin, or an administrator of this active, undeleted
 *  company)? Read fresh; no session check (a restore ends the restorer's own sessions part way). */
export async function mayRestoreCompany(loginId: string, companyId: string, c?: Pick<Client, "query">): Promise<{ isServerAdmin: boolean } | null> {
  const rows = c
    ? await q<{ sa: boolean }>(c, `SELECT l."isServerAdmin" AS sa FROM (${CAN_MANAGE_COMPANY_SQL}) x JOIN yosched_dir."logins" l ON l."id" = $1`, [loginId, companyId])
    : await dirPrisma().$queryRawUnsafe<{ sa: boolean }[]>(`SELECT l."isServerAdmin" AS sa FROM (${CAN_MANAGE_COMPANY_SQL}) x JOIN yosched_dir."logins" l ON l."id" = $1`, loginId, companyId);
  return rows[0] ? { isServerAdmin: rows[0].sa === true } : null;
}

async function requireAuthority(c: Client, actor: ActorClaims, companyId: string): Promise<{ isServerAdmin: boolean }> {
  const may = await mayRestoreCompany(actor.loginId, companyId, c);
  if (may) return may;
  const co = (await q<{ d: boolean }>(c, `SELECT "deletedAt" IS NOT NULL AS d FROM yosched_dir."companies" WHERE "id" = $1`, [companyId]))[0];
  if (co?.d) throw new CompanyDeletedError();
  throw new NotCompanyAdminError();
}

// --- The run ---

export type CompanyRestoreHooks = {
  /** Tests: after the safety file was written, before the directory transaction. */
  afterSafety?: (file: string) => Promise<void>;
  /** Tests: inside the directory transaction, after its writes (a throw rolls it back). */
  inDirectoryTx?: (c: Client) => Promise<void>;
  /** Tests: before schedule i (address order) is restored; a throw stands for a fault there. */
  beforeSchedule?: (i: number, slug: string) => Promise<void>;
  /** Tests: the lock-order runs pause here, holding the fence and the provisioning lock. */
  afterLocks?: () => Promise<void>;
};

/** decoded (card #753 E1): the file already opened and checked by the caller (a server file's company section);
 *  then `bytes` is not read. requireServerAdmin: only a Server Admin may run it (the server file's restore),
 *  checked before and again inside the directory transaction. */
type Common = { companyId: string; actor: ActorClaims; passphrase: string; keyFile?: Buffer | null; choices?: Record<string, ErasedChoice>; decoded?: unknown; requireServerAdmin?: boolean };

/** What restoring this file would do, changing nothing. */
export async function checkCompanyRestore(o: Common & { bytes: Buffer }): Promise<RestoreSummary> {
  const decoded = o.decoded !== undefined ? o.decoded : await decodeBackup(o.bytes, o.passphrase, { keyFile: o.keyFile ?? null });
  const may = await mayRestoreCompany(o.actor.loginId, o.companyId);
  if (!may) throw new NotCompanyAdminError();
  if (o.requireServerAdmin && !may.isServerAdmin) throw new NotServerAdminError();
  const c = await provisioningClient();
  try {
    return summaryOf(await makePlan(c, { companyId: o.companyId, decoded, restorer: { loginId: o.actor.loginId, ...may }, choices: o.choices ?? {} }));
  } finally {
    await c.end().catch(() => {});
  }
}

/** signInRulesSkipped (card #790): a replaced schedule's data carried an old file's sign-in rules and this
 *  restore left them alone (only a Server Admin's applies them), as the schedule restore reports it. */
export type RestoreResult = RestoreSummary & { safetyFile: string; scheduleSafetyFiles: number; signInRulesSkipped: boolean };

/** Restore the company from a file (its company package, or one of its safety copies). */
export async function restoreCompanyBackup(o: Common & { bytes: Buffer; keepName?: string }, hooks: CompanyRestoreHooks = {}): Promise<RestoreResult> {
  // Card #613 3a: a company frozen for its move is never restored (423), before any decoding; again under the fence.
  await refuseIfCompanyMoving(o.companyId);
  const decoded = o.decoded !== undefined ? o.decoded : await decodeBackup(o.bytes, o.passphrase, { keyFile: o.keyFile ?? null }); // CPU work, outside the gates
  const first = await mayRestoreCompany(o.actor.loginId, o.companyId);
  if (!first) throw new NotCompanyAdminError();
  if (o.requireServerAdmin && !first.isServerAdmin) throw new NotServerAdminError();
  let made: string | null = null;
  try {
    return await withRestoreFence(async () => {
      const c = await provisioningClient();
      try {
        try { await lockProvisioning(c, "60s"); } catch (e) { if ((e as { code?: string }).code === "55P03") throw new CompanyRestoreError(RESTORE_BUSY, 503); throw e; }
        await c.query(`SET lock_timeout = '15s'; SET statement_timeout = '120s'`);
        await hooks.afterLocks?.();
        await refuseIfCompanyMoving(o.companyId);
        const may = await mayRestoreCompany(o.actor.loginId, o.companyId, c);
        if (!may) await requireAuthority(c, o.actor, o.companyId);
        const plan = await makePlan(c, { companyId: o.companyId, decoded, restorer: { loginId: o.actor.loginId, isServerAdmin: may!.isServerAdmin }, choices: o.choices ?? {} });
        if (plan.erased.length) throw new CompanyRestoreError(CHOOSE_ERASED, 409);
        const safety = await buildSafety(c, plan);
        let bytes: Buffer;
        try { bytes = await encodeBackup(safety, o.passphrase); } catch (e) {
          if (e instanceof BackupFileError && /too large/.test(e.message)) throw new CompanyRestoreError("This company is too large for one safety copy, so nothing was changed.", 422);
          throw e;
        }
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        made = path.basename(await writeAtomic(companySafetyDir(o.companyId), `pre-restore-${stamp}.yosched-backup`, bytes));
        await hooks.afterSafety?.(made);
        return await run(c, plan, o, made, hooks);
      } finally {
        await unlockProvisioning(c).catch(() => {});
        await c.end().catch(() => {});
        forgetScheduleList();
      }
    });
  } finally {
    if (made) await pruneCompanySafety(o.companyId, made, o.keepName);
    await listSchedules({ fresh: true }).catch(() => {});
  }
}

/** The safety copy: everything this plan can write, as it is NOW (read in one snapshot for the directory
 *  part; each schedule's data from its own consistent snapshot, under the fence). */
async function buildSafety(c: Client, plan: RestorePlan): Promise<CompanySafety> {
  await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  let dir: Omit<CompanySafety, "snapshots">;
  try {
    const server = await thisServerId(c);
    const co = (await q<{ id: string; slug: string; name: string; status: string; deletedAt: Date | null }>(c,
      `SELECT "id", "slug", "name", "status", "deletedAt" FROM yosched_dir."companies" WHERE "id" = $1`, [plan.companyId]))[0];
    const admins = await q<{ r: Record<string, unknown> }>(c, `SELECT row_to_json(a) AS r FROM yosched_dir."company_admins" a WHERE "companyId" = $1 ORDER BY "loginId"`, [plan.companyId]);
    const schedules = await companySchedules(c, plan.companyId);
    const loginIds = [...plan.writes.map((l) => l.id), ...plan.removeCreated.map((l) => l.id)];
    const logins = loginIds.length
      ? await q<{ r: Record<string, unknown> }>(c, `SELECT row_to_json(l) AS r FROM yosched_dir."logins" l WHERE "id" = ANY($1::text[]) ORDER BY "id"`, [loginIds]) : [];
    await c.query("COMMIT");
    dir = {
      kind: COMPANY_SAFETY_KIND, safetyFormat: 1, appVersion: process.env.YOSCHED_VERSION ?? "", createdAt: new Date().toISOString(),
      server: { id: server ?? "" },
      company: { id: co.id, slug: co.slug, name: co.name, status: co.status, deletedAt: co.deletedAt ? new Date(co.deletedAt).toISOString() : null },
      companyAdmins: admins.map((a) => a.r),
      schedules: schedules.map((s) => ({ id: s.id, slug: s.slug, name: s.name, status: s.status, deletedAt: s.deletedAt ? new Date(s.deletedAt).toISOString() : null,
        deletedWithCompany: s.deletedWithCompany, erasedAt: s.erasedAt ? new Date(s.erasedAt).toISOString() : null })),
      signInDetails: plan.restorer.isServerAdmin,
      logins: logins.map((l) => ({ ...l.r, totpSecret: readable(l.r.totpSecret) }) as unknown as SafetyLogin),
      created: plan.inserts.map((l) => ({ id: l.id, email: l.email })),
    };
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    throw e;
  }
  // Each schedule the plan replaces or moves to Deleted, from its own consistent snapshot (under the fence).
  const schemaOf = new Map((await companySchedules(c, plan.companyId)).map((s) => [s.id, s.schemaName]));
  const snapshots: CompanySafety["snapshots"] = [];
  for (const id of [...new Set([...plan.replace.map((r) => r.id), ...plan.moveToDeleted.map((m) => m.id)])]) {
    snapshots.push({ scheduleId: id, payload: await runInSchedule({ id, schemaName: schemaOf.get(id)! }, () => snapshotPayload()) });
  }
  return { ...dir, snapshots };
}

/** The directory transaction, then each schedule, then (a replay) the final transaction. */
async function run(c: Client, plan: RestorePlan, o: Common, safetyFile: string, hooks: CompanyRestoreHooks): Promise<RestoreResult> {
  const summary = summaryOf(plan);
  // 1. The directory, in one transaction (any failure: nothing changed).
  await tx(c, async () => {
    await c.query(COMPANY_RESTORE_SQL.lockSchedules);
    await c.query(COMPANY_RESTORE_SQL.lockCompanies);
    const co = (await q<{ name: string; status: string; deletedAt: Date | null }>(c, COMPANY_RESTORE_SQL.companyForUpdate, [plan.companyId]))[0];
    const rows = await q<ScheduleNow>(c, COMPANY_RESTORE_SQL.schedulesForUpdate, [plan.companyId]);
    const me = await recheckActor(c, o.actor, o.requireServerAdmin === true);
    if (!co || co.status !== "active") throw new CompanyRestoreError(NO_COMPANY, 400);
    if (co.deletedAt) throw new CompanyDeletedError();
    const may = await c.query(COMPANY_RESTORE_SQL.mayManage, [o.actor.loginId, plan.companyId]);
    if (!may.rowCount) throw new NotCompanyAdminError();
    if (plan.restorer.isServerAdmin && !me.isServerAdmin) throw new NotServerAdminError();
    // Nothing moved since the check (the fence and the provisioning lock hold every writer of these rows).
    const byId = new Map(rows.map((r) => [r.id, r]));
    for (const r of plan.replace) if (byId.get(r.id)?.status !== "ready") throw new CompanyRestoreError(RESTORE_CHANGED, 409);

    if (co.name !== plan.companyName) await c.query(COMPANY_RESTORE_SQL.renameCompany, [plan.companyId, plan.companyName]);
    const undelete = plan.replace.filter((r) => r.undelete).map((r) => r.id);
    if (undelete.length) await c.query(COMPANY_RESTORE_SQL.undelete, [undelete]);

    if (plan.credentials) {
      // The logins written, locked in id order, each checked again: one shared since the check is left alone.
      const ids = plan.writes.map((l) => l.id).sort();
      const cur = new Map((await q<{ id: string; sessionVersion: number; totpSecret: string | null; totpEnabled: boolean; passwordHash: string | null; name: string; mustChangePassword: boolean }>(c,
        COMPANY_RESTORE_SQL.loginsForUpdate, [ids])).map((r) => [r.id, r]));
      const shared = await sharedLogins(c, plan.companyId, ids);
      summary.updated = [];
      for (const w of plan.writes) {
        const now = cur.get(w.id);
        if (!now) { summary.missing.push({ email: w.email, name: w.name, reason: "its login was removed meanwhile" }); continue; }
        const use = shared.get(w.id);
        if (use) { summary.unchanged.push({ email: w.email, name: w.name, reason: `shared: ${use}` }); continue; }
        let nowTotp: string | null = null;
        try { nowTotp = now.totpEnabled && now.totpSecret ? decrypt(now.totpSecret) : null; } catch { nowTotp = "\u0000unreadable"; }
        const same = now.name === w.name && now.passwordHash === w.passwordHash && now.mustChangePassword === w.mustChangePassword && nowTotp === (w.totpEnabled ? w.totpSecret : null);
        if (same && w.fileSessionVersion === null) continue;
        const sv = Math.max(Number(now.sessionVersion) || 0, w.fileSessionVersion ?? 0) + 1;
        const base = [w.id, w.name, w.passwordHash, protect(w.totpEnabled ? w.totpSecret : null), w.totpEnabled && !!w.totpSecret, w.mustChangePassword, sv];
        if (w.saved) await c.query(COMPANY_RESTORE_SQL.updateLoginReplay, [...base, w.saved.failedAttempts, w.saved.lockedUntil]);
        else await c.query(COMPANY_RESTORE_SQL.updateLogin, base);
        summary.updated.push(w.email ?? w.name);
      }
      for (const l of plan.inserts) {
        try {
          const base = [l.id, l.email, l.name, l.passwordHash, protect(l.totpEnabled ? l.totpSecret : null), l.totpEnabled && !!l.totpSecret, l.mustChangePassword, (l.fileSessionVersion ?? 0) + 1];
          if (l.saved) await c.query(COMPANY_RESTORE_SQL.insertLoginReplay, [...base, l.saved.failedAttempts, l.saved.lockedUntil, l.saved.createdAt]);
          else await c.query(COMPANY_RESTORE_SQL.insertLogin, base);
        } catch (e) {
          if ((e as { code?: string }).code === "23505") throw new CompanyRestoreError(`A login for ${l.email} was added on this server during the restore. Nothing was changed: restore again.`, 409);
          throw e;
        }
      }
    }

    // The company administrators: exactly the plan's (a package: matched here; a replay: the file's rows).
    const want = plan.admins.map((a) => a.loginId).sort();
    const live = new Set((await q<{ id: string }>(c, COMPANY_RESTORE_SQL.adminLogins, [want])).map((r) => r.id));
    if (plan.source === "safety") {
      await c.query(COMPANY_RESTORE_SQL.deleteAdmins, [plan.companyId]);
      for (const a of plan.admins) {
        if (!live.has(a.loginId)) continue;
        if (a.row) await c.query(COMPANY_RESTORE_SQL.insertAdminRow, [JSON.stringify(a.row)]);
        else await c.query(COMPANY_RESTORE_SQL.insertAdmin, [plan.companyId, a.loginId, o.actor.loginId]);
      }
    } else {
      await c.query(COMPANY_RESTORE_SQL.deleteAdminsExcept, [plan.companyId, want]);
      for (const id of want) if (live.has(id)) await c.query(COMPANY_RESTORE_SQL.insertAdmin, [plan.companyId, id, o.actor.loginId]);
    }
    await hooks.inDirectoryTx?.(c);
    await assertAdminRemains(c);
  });
  forgetScheduleList();

  // 2. Each schedule, in address order: a failure here leaves the ones before restored, and the safety copy
  //    puts everything back.
  const restored: string[] = [];
  let scheduleSafetyFiles = 0;
  let signInRulesSkipped = false; // card #790; a schedule made again needs this build's exact migrations, so never an old file's rules
  const steps = [...plan.replace.map((r) => ({ slug: r.slug, r, m: null as Remake | null })), ...plan.remake.map((m) => ({ slug: m.slug, r: null as Replace | null, m }))]
    .sort((a, b) => a.slug.localeCompare(b.slug));
  for (const [i, s] of steps.entries()) {
    try {
      const may = await mayRestoreCompany(o.actor.loginId, plan.companyId, c);
      if (!may) await requireAuthority(c, o.actor, plan.companyId);
      await hooks.beforeSchedule?.(i, s.slug);
      if (s.r) {
        // Card #753 F: the server's sign-in rules only on a Server Admin's restore, as read just above under the lock.
        const out = await runInSchedule({ id: s.r.id, schemaName: s.r.schemaName }, () =>
          restoreBackup(Buffer.alloc(0), o.passphrase, "replace", null, s.r!.payload, may?.isServerAdmin ? { serverSettings: true } : {}));
        if (out.safetyFile) scheduleSafetyFiles++;
        if (out.signInRulesSkipped) signInRulesSkipped = true;
      } else {
        await remakeSchedule(c, plan, s.m!, o.actor);
      }
      restored.push(s.slug);
    } catch (e) {
      forgetScheduleList();
      throw new CompanyRestorePartialError(restored, s.slug, safetyFile, e instanceof Error ? e.message : String(e));
    }
  }
  forgetScheduleList();

  // 3. A replay: schedules deleted as the file had them, ones made since moved to Deleted, logins it made removed.
  if (plan.source === "safety") {
    try {
      await tx(c, async () => {
        await c.query(`LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`);
        await c.query(`SELECT 1 FROM yosched_dir."companies" WHERE "id" = $1 FOR SHARE`, [plan.companyId]);
        await companySchedules(c, plan.companyId, true);
        await requireAuthority(c, o.actor, plan.companyId);
        for (const d of plan.finalDeleted) {
          await c.query(`UPDATE yosched_dir."schedules" SET "deletedAt" = $2, "deletedWithCompany" = $3, "updatedAt" = now()
            WHERE "id" = $1 AND "status" = 'ready' AND ("deletedAt" IS DISTINCT FROM $2::timestamptz OR "deletedWithCompany" <> $3)`, [d.id, d.deletedAt, d.deletedWithCompany]);
        }
        for (const m of plan.moveToDeleted) {
          await c.query(`UPDATE yosched_dir."schedules" SET "deletedAt" = now(), "deletedWithCompany" = false, "updatedAt" = now() WHERE "id" = $1 AND "deletedAt" IS NULL`, [m.id]);
        }
        if (plan.credentials && plan.removeCreated.length) {
          const ids = plan.removeCreated.map((l) => l.id).sort();
          const there = new Set((await q<{ id: string }>(c, `SELECT "id" FROM yosched_dir."logins" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, [ids])).map((r) => r.id));
          const used = await referencedLogins(c, [...there]);
          summary.removed = [];
          for (const l of plan.removeCreated) {
            if (!there.has(l.id)) continue;
            const use = used.get(l.id);
            if (use) { summary.kept.push({ email: l.email, reason: `still used: ${use}` }); continue; }
            await c.query(`DELETE FROM yosched_dir."logins" WHERE "id" = $1`, [l.id]);
            summary.removed.push(l.email);
          }
        }
        await assertAdminRemains(c);
      });
    } catch (e) {
      throw new CompanyRestorePartialError(restored, "the last step (deleted schedules and logins)", safetyFile, e instanceof Error ? e.message : String(e));
    } finally {
      forgetScheduleList();
    }
  }
  return { ...summary, safetyFile, scheduleSafetyFiles, signInRulesSkipped };
}

/** An erased schedule made again: a new id at the chosen address, filled from the file, then made ready. */
async function remakeSchedule(c: Client, plan: RestorePlan, m: Remake, actor: ActorClaims): Promise<void> {
  const id = newScheduleId();
  let rowMade = false;
  try {
    rowMade = true; // set before the insert: a lost reply still gets cleaned up (the guarded drop matches only this fresh id)
    const schema = await makeScheduleSchema(c, { id, companyId: plan.companyId, slug: m.slug, name: m.name });
    await fillFromPackage(c, m.payload, m.target);
    await tx(c, async () => {
      await c.query(FIRST_RUN_LOCK_SQL);
      await c.query(`LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`);
      const row = (await q<{ status: string }>(c, `SELECT "status" FROM yosched_dir."schedules" WHERE "id" = $1 FOR UPDATE`, [id]))[0];
      if (row?.status !== "provisioning") throw new Error(`schedule ${id} is no longer being made`);
      await assertFirstRunClosed(c);
      const may = await c.query(`${CAN_MANAGE_COMPANY_SQL} FOR KEY SHARE OF l`, [actor.loginId, plan.companyId]);
      if (!may.rowCount) throw new NotCompanyAdminError();
      await c.query(`SET LOCAL search_path TO "${assertSchemaName(schema)}"`);
      const live = (await q<{ id: string }>(c, `SELECT "id" FROM yosched_dir."logins" WHERE "id" IN (SELECT "loginId" FROM "users" WHERE "loginId" IS NOT NULL) ORDER BY "id" FOR KEY SHARE`)).map((r) => r.id);
      await c.query(`UPDATE "users" SET "loginId" = NULL, "isActive" = false, "updatedAt" = now() WHERE "loginId" IS NOT NULL AND NOT ("loginId" = ANY($1::text[]))`, [live]);
      await c.query(`UPDATE yosched_dir."schedules" SET "status" = 'ready', "updatedAt" = now() WHERE "id" = $1`, [id]);
    });
  } catch (e) {
    if (rowMade) await dropFailedProvisioning(c, id).catch(() => {});
    if (e instanceof SlugTakenError) throw new Error(`the address "${m.slug}" was taken meanwhile`);
    throw e;
  } finally {
    await c.query(`SET search_path TO DEFAULT`).catch(() => {});
  }
}

/** One transaction on the run's client (rolled back on any error; a lock wait that ran out is busy). */
async function tx<T>(c: Client, fn: () => Promise<T>): Promise<T> {
  await c.query("BEGIN");
  try {
    const out = await fn();
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    if ((e as { code?: string }).code === "55P03") throw new CompanyRestoreError(RESTORE_BUSY, 503);
    throw e;
  }
}

/** Keep the newest N safety copies (the server's keepSafety): never the one just made, nor the one being
 *  replayed. Never fails a restore. */
async function pruneCompanySafety(companyId: string, made: string, keepName?: string): Promise<void> {
  try {
    const keep = (await dirPrisma().$queryRawUnsafe<{ k: number }[]>(`SELECT "keepSafety" AS k FROM yosched_dir."server_backup_settings" WHERE "id" = 'default'`))[0]?.k ?? 10;
    const dir = companySafetyDir(companyId);
    await removeFiles(dir, planSafetyPrune(await listBackupFolder(dir), keep, made).filter((n) => n !== keepName));
    await cleanPartials(dir).catch(() => {});
  } catch (e) {
    console.error(`[backup] old company safety copies couldn't be removed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

export { SessionEndedError };
