// Card #612 S5b: a company package moves a whole company (every schedule and the company's administrators) to
// another server in one file. Export refuses unless the exporter can back up EVERY schedule (a partial package
// would silently lose schedules). Import is for server administrators only and is all or nothing: the
// provisioning lock is held for the whole run, the company is 'importing' and every schedule 'provisioning'
// until ONE final transaction makes them all active and ready; any failure removes everything it made.
//
// The file is the format-1 envelope (a passphrase), with { kind: "company-package" }: every older restore
// path refuses an object with a kind, and the schedule importer names it.
//
// Card #753 slice D1: package format 2 is complete and portable. It records the server it came from, the
// company's and schedules' ids, and, ONLY when a Server Admin exported it, how each person signs in (the
// password hash, the two-factor key readable inside the encrypted file, and whether the password must be
// changed). Only a Server Admin may set anyone's password or two-factor sign-in in the app, so a Company
// Admin's file carries who the people are and nothing more. Importing is "moving the company in": a person
// with no login here is re-added from the file (never as a Server Admin) in the import's final transaction; a
// person with a login here keeps it unchanged. Format 1 files still check and import as before.

import { decodeBackup, encodeBackup, BackupFileError, BackupConflictError } from "@/lib/backup/format";
import { encrypt, decrypt } from "@/lib/crypto";
import { SERVER_ID_RE } from "@/lib/backup/server-part";
import { backupFileName } from "@/lib/backup/reminder";
import type { BackupPayload } from "@/lib/backup/tables";
import { checkScheduleInput } from "./schedule-input";
import { dirPrisma } from "./client";
import { findLoginByEmail } from "./logins";
import { CopyNotAllowedError, CopySourceVersionError, readSourceSnapshot } from "./copy-schedule";
import { CompanySlugTakenError, insertCompanyAdminsInFlip } from "./company-admin";
import {
  assertFirstRunClosed, dropFailedCompany, dropFailedProvisioning, FIRST_RUN_LOCK_SQL, flipStepsFor, lockProvisioning, makeScheduleSchema, newScheduleId,
  provisioningClient, unlockProvisioning, PROVISION_TIMEOUT_MS,
} from "./provision";
import { listSchedules } from "./schedules";
import { COMPANY_DELETED } from "./deleted-errors";
import { SERVER_BACKUP_KIND, SERVER_BACKUP_REFUSAL } from "@/lib/backup/tables";
import {
  checkPackageBackup, checkPackageLogins, type MigrationRule, fillFromPackage, mapPackageLogins, recordGrants,
  type NotLinked, type PackageLogin, type PackageWords,
} from "./schedule-package";

export const COMPANY_PACKAGE_KIND = "company-package";
/** A file-format bound (not a setting): the most schedules one company package carries. */
export const MAX_COMPANY_SCHEDULES = 50;

/** The newest package format this build writes and reads. */
export const COMPANY_PACKAGE_FORMAT = 2;
/** Card #753 D1: how one person signs in, in a Server Admin's file only. The two-factor key is readable
 *  (inside the encrypted file), so a server with another key can protect it again. */
export type SignInDetails = { passwordHash: string | null; totp: { enabled: boolean; secret: string | null }; mustChangePassword: boolean };
export type CompanyPackageLogin = PackageLogin & { signIn?: SignInDetails };
/** `id` from format 2 on. */
export type CompanyPackageSchedule = { id?: string; slug: string; name: string; backup: BackupPayload };
export type CompanyPackage = {
  kind: typeof COMPANY_PACKAGE_KIND;
  packageFormat: 1 | 2;
  appVersion: string;
  createdAt: string;
  /** Format 2: the server the file came from. */
  server?: { id: string; name: string };
  /** Format 2: true when a Server Admin exported it, and then every person has `signIn`. */
  signInDetails?: boolean;
  /** `id` from format 2 on. */
  company: { id?: string; slug: string; name: string };
  /** Every login a schedule's users rows name, plus every company administrator: who they are, and (in a
   *  Server Admin's format-2 file) how they sign in. Never the Server Admin flag, session or lockout. */
  logins: CompanyPackageLogin[];
  /** Ids into logins. */
  companyAdmins: string[];
  schedules: CompanyPackageSchedule[];
};

/** A refusal of an export, with its HTTP status. */
export class CompanyExportError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "CompanyExportError"; }
}
/** Card #753 D1: someone with the email of a person being re-added got a login here during the import. */
export class ImportLoginTakenError extends Error {
  constructor(email: string) { super(`A login for ${email} was added on this server during the import. Nothing was imported: import the file again.`); this.name = "ImportLoginTakenError"; }
}
/** Only a server administrator imports a company, and the final transaction checks it again. */
export class NotServerAdminError extends Error {
  constructor() { super("You are no longer a server administrator."); this.name = "NotServerAdminError"; }
}

const TOO_LARGE = "This company is too large for one file. Move its schedules one at a time.";
const TOO_MANY = `This company has more than ${MAX_COMPANY_SCHEDULES} schedules. Move its schedules one at a time.`;
const COMPANY_WORDS: PackageWords = { owner: "The company package's", it: "The company package", the: "the company package", kind: "company package", again: "the company" };
const scheduleWords = (slug: string): PackageWords => ({
  owner: `In schedule "${slug}" of the company package, the`, it: `Schedule "${slug}" of the company package`,
  the: `schedule "${slug}" of the company package`, kind: "company package", again: "the company",
});
const SHAPE = "The company package's contents are not in the expected shape";
const fail = (m: string): never => { throw new BackupFileError(m); };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).length === keys.length && keys.every((k) => k in o);
/** A company or schedule id as this server makes them (compared only; never part of a name). */
const ID_RE = /^[a-z0-9]{1,64}$/;
/** A two-factor key as the app makes them (base32). */
const TOTP_SECRET_RE = /^[A-Z2-7]{16,128}=*$/;
const UNREADABLE_TOTP = "A person's two-factor key can't be read with this server's key, so the file would lose it. Nothing was saved.";

// --- Export ---

export type CompanyExportHooks = {
  /** Tests: the snapshot reader (a spy around readSourceSnapshot). */
  snapshot?: (scheduleId: string, loginId: string) => Promise<BackupPayload>;
  /** Tests: the size bound (default: the restore limit, 1 GB of JSON). */
  maxBytes?: number;
  /** Tests: after every snapshot, before the logins are read. */
  afterSnapshots?: () => Promise<void>;
  /** Tests: change the finished package before it is checked. */
  beforeValidate?: (p: CompanyPackage) => Promise<void>;
};

/** The package of a whole company. The caller checks the company authority (canManageCompany); each
 *  schedule needs what a backup of it needs (readSourceSnapshot), and any refusal refuses the whole export.
 *  Schedules are read one after another (each a consistent snapshot of its own; the package is not one
 *  point in time across schedules). */
export async function buildCompanyPackage(o: { companyId: string; actorLoginId: string }, hooks: CompanyExportHooks = {}): Promise<CompanyPackage> {
  const company = await dirPrisma().company.findUnique({ where: { id: o.companyId }, select: { slug: true, name: true, status: true, deletedAt: true } });
  if (!company || company.status !== "active") throw new CompanyExportError("Choose a company to export.", 400);
  if (company.deletedAt) throw new CompanyExportError(COMPANY_DELETED, 410); // card #719: restore it first
  // Card #719: a deleted schedule is not part of the export (nor counted in the limit below).
  const rows = await dirPrisma().schedule.findMany({ where: { companyId: o.companyId, deletedAt: null }, select: { id: true, slug: true, name: true, status: true }, orderBy: { slug: "asc" } });
  // The importer's limit, before anything is copied.
  if (rows.length > MAX_COMPANY_SCHEDULES) throw new CompanyExportError(TOO_MANY, 422);
  // Only 'ready' schedules exist in a complete company; anything else refuses (no silent gaps).
  if (rows.some((s) => s.status !== "ready")) throw new CompanyExportError("A schedule of this company is being made. Try again when it is done.", 409);

  const snapshot = hooks.snapshot ?? readSourceSnapshot;
  const maxBytes = hooks.maxBytes ?? (await import("@/lib/backup/format")).MAX_UNPACKED_BYTES;
  const schedules: CompanyPackageSchedule[] = [];
  let total = 0;
  for (const s of rows) {
    let backup: BackupPayload;
    try {
      backup = await snapshot(s.id, o.actorLoginId);
    } catch (e) {
      if (e instanceof CopyNotAllowedError) throw new CompanyExportError(`You can't back up ${s.name}, so the company can't be exported.`, 403);
      if (e instanceof CopySourceVersionError) throw new CompanyExportError(`${s.name} is being updated. Try again in a few minutes.`, 503);
      throw e;
    }
    total += Buffer.byteLength(JSON.stringify(backup));
    if (total > maxBytes) throw new CompanyExportError(TOO_LARGE, 422); // before the next snapshot is kept
    schedules.push({ id: s.id, slug: s.slug, name: s.name, backup });
  }
  await hooks.afterSnapshots?.();

  const admins = await dirPrisma().$queryRawUnsafe<{ loginId: string }[]>(
    `SELECT "loginId" FROM yosched_dir."company_admins" WHERE "companyId" = $1 ORDER BY "loginId"`, o.companyId);
  const ids = packageLoginIds(admins.map((a) => a.loginId), schedules);
  // Card #753 D1: the people and whether the exporter is a Server Admin NOW, in ONE statement (one snapshot):
  // a Server Admin demoted before this read gets the identity-only file.
  type Row = PackageLoginRow & { sa: boolean };
  const read = await dirPrisma().$queryRawUnsafe<(Omit<Row, "id"> & { id: string | null })[]>(
    `WITH me AS (SELECT EXISTS (SELECT 1 FROM yosched_dir."logins" WHERE "id" = $2 AND "isServerAdmin") AS sa)
     SELECT me.sa, l."id", l."email", l."name", l."passwordHash", l."totpSecret", l."totpEnabled", l."mustChangePassword"
       FROM me LEFT JOIN yosched_dir."logins" l ON l."id" = ANY($1::text[]) ORDER BY l."id"`, [...ids].sort(), o.actorLoginId);
  const signInDetails = read[0]?.sa === true;
  const found = read.filter((r): r is Row => r.id !== null);
  const server = (await dirPrisma().$queryRawUnsafe<{ id: string; name: string }[]>(
    `SELECT "serverId" AS id, "serverName" AS name FROM yosched_dir."server_settings" WHERE "id" = 'default'`))[0];
  if (!server) throw new CompanyExportError("This server has no id yet, so the company can't be packaged.", 500);
  const pkg = assembleCompanyPackage({
    server, company: { id: o.companyId, slug: company.slug, name: company.name }, schedules, admins: admins.map((a) => a.loginId), logins: found,
    signInDetails, keepMailPassword: false, revealTotp: decrypt, appVersion: process.env.YOSCHED_VERSION ?? "", createdAt: new Date().toISOString(),
  });
  await hooks.beforeValidate?.(pkg);
  // Never write a file this build's own import would refuse (an old directory may hold a schedule address
  // that is reserved today, for example).
  try {
    validateCompanyPackage(JSON.parse(JSON.stringify(pkg)));
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    console.error(`[schedules] company ${company.slug} could not be packaged: ${reason}`);
    throw new CompanyExportError(`The company could not be packaged: ${reason}`, 500);
  }
  return pkg;
}

/** Card #753 E1: one person's directory row as a package reads it (the two-factor key as stored here, or
 *  already readable in the server file's directory part: see revealTotp). */
export type PackageLoginRow = { id: string; email: string | null; name: string; passwordHash: string | null; totpSecret: string | null; totpEnabled: boolean; mustChangePassword: boolean };

/** Every login a package names: its company administrators and every login its schedules' users rows link. */
export function packageLoginIds(admins: string[], schedules: CompanyPackageSchedule[]): Set<string> {
  const ids = new Set<string>(admins);
  for (const s of schedules) for (const u of s.backup.tables.users ?? []) if (typeof u.loginId === "string") ids.add(u.loginId);
  return ids;
}

/** The SMTP password of one schedule's tables cleared (the mail settings switched off where one was set): the
 *  export does it, and moving a company in from a server file (card #753 E2), which keeps it as stored. */
export function clearMailPasswords(t: Record<string, Record<string, unknown>[]>): void {
  if (t.email_settings) t.email_settings = t.email_settings.map((r) => (r.password ? { ...r, password: null, enabled: false } : { ...r, password: null }));
}

/** Card #753 E1: the package of a company from its parts, the ONE function the export and the server file's
 *  company sections share: who is in it, the links to people no longer here cleared, how each person signs in
 *  (with sign-in details) and the SMTP password (cleared, mail off, unless keepMailPassword: the server file is a
 *  same-server recovery file and keeps it as stored). `logins` holds at least every login the package names
 *  that exists (sorted by id); `schedules` are changed in place, as the export always did. */
export function assembleCompanyPackage(o: {
  server: { id: string; name: string };
  company: { id: string; slug: string; name: string };
  schedules: CompanyPackageSchedule[];
  admins: string[];
  logins: PackageLoginRow[];
  signInDetails: boolean;
  keepMailPassword: boolean;
  revealTotp: (stored: string) => string;
  appVersion: string;
  createdAt: string;
}): CompanyPackage {
  const ids = packageLoginIds(o.admins, o.schedules);
  const found = o.logins.filter((l) => ids.has(l.id));
  const known = new Set(found.map((l) => l.id));
  const loginOf = (l: PackageLoginRow): CompanyPackageLogin => {
    if (!o.signInDetails) return { id: l.id, email: l.email, name: l.name };
    // Two-factor sign-in counts only with a key (as sign-in checks it); the key travels readable.
    let secret: string | null = null;
    if (l.totpEnabled && l.totpSecret) {
      try { secret = o.revealTotp(l.totpSecret); } catch { throw new CompanyExportError(UNREADABLE_TOTP, 500); }
    }
    return { id: l.id, email: l.email, name: l.name,
      signIn: { passwordHash: l.passwordHash, totp: { enabled: secret !== null, secret }, mustChangePassword: l.mustChangePassword } };
  };
  for (const s of o.schedules) {
    const t = s.backup.tables;
    // A login deleted since the snapshot: its rows travel unlinked, so the package passes its own validator.
    t.users = (t.users ?? []).map((u) => (typeof u.loginId === "string" && !known.has(u.loginId) ? { ...u, loginId: null } : u));
    // The SMTP password is a secret of this server: an export never carries it; the mail settings arrive switched off.
    if (!o.keepMailPassword) clearMailPasswords(t);
  }
  return {
    kind: COMPANY_PACKAGE_KIND,
    packageFormat: 2,
    appVersion: o.appVersion,
    createdAt: o.createdAt,
    server: { id: o.server.id, name: o.server.name },
    signInDetails: o.signInDetails,
    company: { id: o.company.id, slug: o.company.slug, name: o.company.name },
    logins: found.map(loginOf),
    companyAdmins: o.admins.filter((id) => known.has(id)),
    schedules: o.schedules,
  };
}

/** The package file (the format-1 envelope, the passphrase) and its file name. */
/** Card #795: `startedAt` (taken before the first schedule's snapshot) and `scheduleIds` (every schedule the file
 *  holds) let the caller mark those schedules backed up. */
export async function exportCompanyPackage(o: { companyId: string; actorLoginId: string; passphrase: string }, hooks: CompanyExportHooks = {}): Promise<{ bytes: Buffer; fileName: string; startedAt: Date; scheduleIds: string[] }> {
  const startedAt = new Date();
  const pkg = await buildCompanyPackage(o, hooks);
  let bytes: Buffer;
  try {
    bytes = await encodeBackup(pkg, o.passphrase);
  } catch (e) {
    if (e instanceof BackupFileError && /too large/.test(e.message)) throw new CompanyExportError(TOO_LARGE, 422);
    throw e;
  }
  const scheduleIds = pkg.schedules.flatMap((x) => (typeof x.id === "string" ? [x.id] : []));
  return { bytes, fileName: backupFileName(new Date(pkg.createdAt)).replace(/^YoSched backup /, `YoSched company ${pkg.company.slug} `), startedAt, scheduleIds };
}

// --- Checking a file ---

/** Check a decoded file is a company package this build can import, BEFORE anything is made. Damage →
 *  BackupFileError (422); another build → BackupConflictError (409). Each schedule's data gets exactly the
 *  schedule package's checks (checkPackageBackup). */
/** opts (card #753 E1): `migrations` "notNewer" for a restore in place (an import needs this build's exactly);
 *  `maxSchedules` a higher bound for a server file's section (the import's bound is MAX_COMPANY_SCHEDULES). */
export function validateCompanyPackage(raw: unknown, opts: { migrations?: MigrationRule; maxSchedules?: number } = {}): CompanyPackage {
  if (!isObj(raw)) fail(SHAPE);
  const p = raw as Record<string, unknown>;
  if (p.kind === "directory") fail("This is a logins backup, not a company package.");
  if (p.kind === SERVER_BACKUP_KIND) fail(SERVER_BACKUP_REFUSAL); // card #753 E1
  if (!("kind" in p)) fail("This is a schedule backup, not a company package. Restore it on that schedule's backup page instead.");
  if (p.kind === "schedule-package") fail("This is a schedule package, not a company package. Import it as a new schedule in a company instead.");
  // Card #753 D2: a company's safety copy is restored only on that company's page.
  if (p.kind === "company-safety") fail("This is a company's safety copy, not a company package. Restore it with Restore this company on that company's page.");
  if (p.kind !== COMPANY_PACKAGE_KIND) fail(SHAPE);
  if (typeof p.packageFormat === "number" && p.packageFormat > COMPANY_PACKAGE_FORMAT) throw new BackupConflictError("This company package was made by a newer YoSched. Update this server first, then import it.");
  const v2 = p.packageFormat === 2;
  if (p.packageFormat !== 1 && !v2) fail(SHAPE);
  if (!exactKeys(p, v2 ? ["kind", "packageFormat", "appVersion", "createdAt", "server", "signInDetails", "company", "logins", "companyAdmins", "schedules"]
    : ["kind", "packageFormat", "appVersion", "createdAt", "company", "logins", "companyAdmins", "schedules"])) fail(SHAPE);
  if (typeof p.appVersion !== "string" || typeof p.createdAt !== "string") fail(SHAPE);
  const c = p.company;
  if (!isObj(c) || !exactKeys(c, v2 ? ["id", "slug", "name"] : ["slug", "name"]) || Object.values(c).some((x) => typeof x !== "string" || x.length > 200)) fail(SHAPE);
  if (v2 && !ID_RE.test((c as Record<string, string>).id)) fail("The company package's company id is damaged");
  if (v2) {
    const sv = p.server;
    if (!isObj(sv) || !exactKeys(sv, ["id", "name"]) || typeof sv.id !== "string" || !SERVER_ID_RE.test(sv.id) || typeof sv.name !== "string" || sv.name.length > 200) fail("The company package's server is damaged");
    if (typeof p.signInDetails !== "boolean") fail(SHAPE);
  }

  // Format 2 with sign-in details: every person has them, each checked here, and the rest of the checks see
  // who they are (the identity part) exactly as in format 1.
  let people = p.logins;
  if (v2 && p.signInDetails === true) {
    if (!Array.isArray(people)) fail(SHAPE);
    people = (people as unknown[]).map((l) => {
      if (!isObj(l) || !exactKeys(l, ["id", "email", "name", "signIn"])) fail("The company package's people are damaged");
      checkSignIn((l as Record<string, unknown>).signIn);
      const who = l as Record<string, unknown>;
      return { id: who.id, email: who.email, name: who.name };
    });
  }
  const ids = checkPackageLogins(people, COMPANY_WORDS);
  if (!Array.isArray(p.companyAdmins)) fail(SHAPE);
  const admins = new Set<string>();
  for (const a of p.companyAdmins as unknown[]) {
    if (typeof a !== "string" || !ids.has(a)) fail("The company package names an administrator it doesn't list");
    if (admins.has(a as string)) fail("The company package lists an administrator twice");
    admins.add(a as string);
  }

  if (!Array.isArray(p.schedules)) fail(SHAPE);
  const list = p.schedules as unknown[];
  if (list.length > (opts.maxSchedules ?? MAX_COMPANY_SCHEDULES)) fail(`The company package has more than ${MAX_COMPANY_SCHEDULES} schedules`);
  const slugs = new Set<string>();
  const scheduleIds = new Set<string>();
  const named = new Set<string>(admins);
  for (const s of list) {
    if (!isObj(s) || !exactKeys(s, v2 ? ["id", "slug", "name", "backup"] : ["slug", "name", "backup"]) || typeof s.slug !== "string" || typeof s.name !== "string") fail("The company package's schedules are damaged");
    if (v2) {
      const id = (s as { id: unknown }).id;
      if (typeof id !== "string" || !ID_RE.test(id)) fail("The company package's schedules are damaged");
      if (scheduleIds.has(id as string)) fail("The company package lists one schedule twice");
      scheduleIds.add(id as string);
    }
    const slug = (s as { slug: string }).slug;
    const checked = checkScheduleInput({ name: "x", slug });
    if ("error" in checked || checked.slug !== slug) fail(`The company package has a schedule address that can't be used here: "${slug}"`);
    if (slugs.has(slug)) fail(`The company package has two schedules at the address "${slug}"`);
    slugs.add(slug);
    const name = (s as { name: string }).name;
    if (!name.trim() || name.length > 100) fail(`The company package's schedule "${slug}" has no usable name`);
    for (const id of checkPackageBackup((s as { backup: unknown }).backup, ids, scheduleWords(slug), opts.migrations ?? "exact")) named.add(id);
  }
  // Referenced ⇔ listed: the package lists nobody that no schedule or administrator role names.
  if ([...ids].some((id) => !named.has(id))) fail("The company package lists a person no schedule or administrator in it names");
  return p as unknown as CompanyPackage;
}

/** Card #753 D1: one person's sign-in details in a format-2 file. */
function checkSignIn(raw: unknown): void {
  const bad = "The company package's sign-in details are damaged";
  if (!isObj(raw) || !exactKeys(raw, ["passwordHash", "totp", "mustChangePassword"])) fail(bad);
  const s = raw as Record<string, unknown>;
  if (s.passwordHash !== null && (typeof s.passwordHash !== "string" || !s.passwordHash || s.passwordHash.length > 200)) fail(bad);
  if (typeof s.mustChangePassword !== "boolean") fail(bad);
  const t = s.totp;
  if (!isObj(t) || !exactKeys(t, ["enabled", "secret"]) || typeof t.enabled !== "boolean") fail(bad);
  const totp = t as { enabled: boolean; secret: unknown };
  // On: a key as the app makes them. Off: no key (sign-in would ignore one).
  if (totp.enabled ? typeof totp.secret !== "string" || !TOTP_SECRET_RE.test(totp.secret) : totp.secret !== null) fail(bad);
}

/** Card #753 D1: what a check says about where a file came from. */
export type CompanyPackageOrigin = {
  packageFormat: number;
  /** The server it came from (format 2), else null. */
  server: { id: string; name: string } | null;
  /** The file came from THIS server. */
  sameServer: boolean;
  signInDetails: boolean;
  /** This server's file of a company that is still here (active), else null. */
  companyHere: { slug: string; name: string } | null;
  /** People with no login here whom an import with access would re-add from the file. */
  reAddable: number;
};

/** What a file holds and how many of its people have a login here, changing nothing. */
export async function checkCompanyPackage(bytes: Buffer, passphrase: string): Promise<CompanyPackageOrigin & {
  company: { slug: string; name: string }; createdAt: string; appVersion: string;
  schedules: { slug: string; name: string; counts: Record<string, number> }[];
  logins: number; matchedHere: number; companyAdmins: number; companyAdminsMatchedHere: number;
  /** Card #613 3b: the people whose email already signs in here (matched exactly, as sign-in matches), in the
   *  file's order: they keep this server's password. Bounded by the package's own login cap. */
  keptHere: { email: string; name: string }[];
}> {
  const pkg = validateCompanyPackage(await decodeBackup(bytes, passphrase));
  const here = new Set<string>();
  const keptHere: { email: string; name: string }[] = [];
  let reAddable = 0;
  for (const l of pkg.logins) {
    if (l.email !== null && (await findLoginByEmail(l.email))) { here.add(l.id); keptHere.push({ email: l.email, name: l.name }); }
    else if (l.email !== null && l.signIn) reAddable++;
  }
  const thisServer = (await dirPrisma().$queryRawUnsafe<{ id: string }[]>(`SELECT "serverId" AS id FROM yosched_dir."server_settings" WHERE "id" = 'default'`))[0]?.id;
  const sameServer = !!pkg.server && pkg.server.id === thisServer;
  const still = sameServer && pkg.company.id
    ? await dirPrisma().company.findUnique({ where: { id: pkg.company.id }, select: { slug: true, name: true, status: true, deletedAt: true } }) : null;
  return {
    packageFormat: pkg.packageFormat, server: pkg.server ?? null, sameServer, signInDetails: pkg.signInDetails === true,
    companyHere: still && still.status === "active" && !still.deletedAt ? { slug: still.slug, name: still.name } : null, reAddable,
    company: { slug: pkg.company.slug, name: pkg.company.name }, createdAt: pkg.createdAt, appVersion: pkg.appVersion,
    schedules: pkg.schedules.map((s) => ({ slug: s.slug, name: s.name, counts: s.backup.counts })),
    logins: pkg.logins.length, matchedHere: here.size,
    companyAdmins: pkg.companyAdmins.length, companyAdminsMatchedHere: pkg.companyAdmins.filter((id) => here.has(id)).length, keptHere,
  };
}

// --- Import ---

export type CompanyImportHooks = {
  /** Tests: after the people were matched, before anything is made. */
  afterMapping?: () => Promise<void>;
  /** Tests: right after the company row was saved; a throw here stands for a reply lost after the commit. */
  afterCompanyInsert?: () => Promise<void>;
  /** Tests: inside schedule i's fill transaction, after its rows were written. */
  afterReplace?: (i: number) => Promise<void>;
  /** Tests: after schedule i was made and filled (still provisioning). */
  afterSchedule?: (i: number) => Promise<void>;
  /** Tests: after every schedule was filled, before the final transaction. */
  beforeFinal?: () => Promise<void>;
  /** Tests: inside the final transaction, after the company was made active (not yet committed). */
  afterActivate?: () => Promise<void>;
  /** Tests: inside the final transaction, in schedule i's flip steps. */
  inFlip?: (i: number) => Promise<void>;
  /** Tests: right after the final COMMIT; a throw here stands for its reply lost. */
  afterCommit?: () => Promise<void>;
};

export type CompanyImportResult = {
  companyId: string; slug: string;
  schedules: { id: string; slug: string; schemaName: string }[];
  notLinked: NotLinked[]; adminsNotLinked: NotLinked[];
  /** Card #753 D1: people with no login here, re-added from the file. */
  reAdded: { email: string; name: string }[];
  /** Card #613 3b: with access, the people whose email already signs in here (linked or not), in the file's order:
   *  nothing of their login changed, so they keep this server's password. Without access, nobody. */
  keptHere: { email: string; name: string }[];
  /** Card #613 3b: how the people re-added were given their sign-ins. */
  signIns: CompanyImportSignIns;
};

/** Card #613 3b: "carry" re-adds a person with the password and two-step sign-in the file holds (card #753 D1);
 *  "fresh" re-adds them with no password, two-step sign-in off and "must change password" set. */
export type CompanyImportSignIns = "carry" | "fresh";
export const COMPANY_IMPORT_SIGN_INS: readonly CompanyImportSignIns[] = ["carry", "fresh"];

/** Make a NEW company (name and slug chosen here) from a company package: every schedule, filled as a schedule
 *  import fills one, and the company administrators matched as its people are. A server administrator only.
 *  All or nothing: nothing is visible until the final transaction commits, and any failure removes it all. */
export async function importCompanyPackage(
  o: { bytes: Buffer; passphrase: string; name: string; slug: string; withAccess: boolean; importer: { loginId: string; name: string };
    /** Card #613 3b: how people with no login here are re-added; left out, "carry" (as before). */
    signIns?: CompanyImportSignIns;
    /** Card #753 E2: a server file's section, already decoded (bytes unused), and its schedules that were deleted
     *  when that file was made (id -> deletedAt): they arrive in Deleted. */
    decoded?: unknown; deletedThen?: Map<string, string> },
  hooks: CompanyImportHooks = {},
): Promise<CompanyImportResult> {
  const me = await dirPrisma().login.findUnique({ where: { id: o.importer.loginId }, select: { isServerAdmin: true } });
  if (!me?.isServerAdmin) throw new NotServerAdminError();
  const pkg = validateCompanyPackage(o.decoded ?? await decodeBackup(o.bytes, o.passphrase));

  const signIns: CompanyImportSignIns = o.signIns ?? "carry";
  if (!COMPANY_IMPORT_SIGN_INS.includes(signIns)) throw new Error(`unknown signIns ${String(signIns)}`);
  const { target, notLinked } = await mapPackageLogins(pkg.logins, o.withAccess, o.importer.loginId);
  // Card #613 3b: from the same mapping, before anyone is re-added: everyone whose email found a login here.
  const keptHere = o.withAccess
    ? pkg.logins.filter((l) => l.email !== null && (target.has(l.id) || notLinked.get(l.id)?.reason === "not allowed here")).map((l) => ({ email: l.email!, name: l.name }))
    : [];
  // Card #753 D1: with access, a person with no login here whom the file says how to sign in is re-added: a new
  // login, made in the final transaction (so a failure anywhere leaves none, and a lost COMMIT reply can't
  // remove it), linked from the start (its id is in `target`). Never a Server Admin. The two-factor key is
  // protected with this server's key now, before anything is made.
  type ReAdd = { id: string; email: string; name: string; passwordHash: string | null; totpSecret: string | null; totpEnabled: boolean; mustChangePassword: boolean };
  const reAdd: ReAdd[] = [];
  if (o.withAccess && pkg.signInDetails) {
    for (const l of pkg.logins) {
      if (!l.signIn || l.email === null || notLinked.get(l.id)?.reason !== "no login here") continue;
      const id = newScheduleId();
      target.set(l.id, id);
      notLinked.delete(l.id);
      if (signIns === "fresh") {
        // Card #613 3b: nothing of how they signed in there; a Server Admin here gives each one a password.
        reAdd.push({ id, email: l.email, name: l.name, passwordHash: null, totpSecret: null, totpEnabled: false, mustChangePassword: true });
        continue;
      }
      let totpSecret: string | null = null;
      if (l.signIn.totp.enabled && l.signIn.totp.secret) {
        try { totpSecret = encrypt(l.signIn.totp.secret); } catch {
          throw new BackupConflictError("This server can't protect two-factor keys (its key is not set up), so the people in this file can't be re-added. Nothing was imported.");
        }
      }
      reAdd.push({ id, email: l.email, name: l.name, passwordHash: l.signIn.passwordHash, totpSecret, totpEnabled: totpSecret !== null, mustChangePassword: l.signIn.mustChangePassword });
    }
  }
  const adminsNotLinked: NotLinked[] = [];
  const adminTargets: string[] = [];
  const byId = new Map(pkg.logins.map((l) => [l.id, l]));
  for (const a of pkg.companyAdmins) {
    const l = byId.get(a)!;
    const to = o.withAccess ? target.get(a) : undefined;
    if (to) { if (!adminTargets.includes(to)) adminTargets.push(to); continue; }
    adminsNotLinked.push({ email: l.email, name: l.name, reason: o.withAccess ? (notLinked.get(a)?.reason ?? "no login here") : "not chosen" });
  }
  await hooks.afterMapping?.();

  const client = await provisioningClient();
  const timer = setTimeout(() => { void client.end().catch(() => {}); }, PROVISION_TIMEOUT_MS * Math.max(1, pkg.schedules.length));
  const companyId = newScheduleId();
  let companyMade = false;
  const made: { id: string; slug: string; schemaName: string }[] = [];
  const deletedAt = new Map<string, string>(); // new schedule id -> the file's deletedAt (card #753 E2)
  try {
    // One run at a time, held to the end: every schedule stays provisioning, so no cleanup can fire.
    await lockProvisioning(client, "60s");
    await client.query(`SET lock_timeout = '15s'; SET statement_timeout = '120s'`);
    // Set before the insert: a row saved whose reply is lost must still be cleaned up. Safe when nothing was
    // saved, because the guarded delete matches only this run's fresh id, still importing and empty.
    companyMade = true;
    try {
      await client.query(`INSERT INTO yosched_dir.companies ("id", "slug", "name", "status", "updatedAt") VALUES ($1, $2, $3, 'importing', now())`, [companyId, o.slug, o.name]);
    } catch (e) {
      if ((e as { code?: string }).code === "23505") throw new CompanySlugTakenError();
      throw e;
    }
    await hooks.afterCompanyInsert?.();

    for (const [i, s] of pkg.schedules.entries()) {
      const id = newScheduleId();
      made.push({ id, slug: s.slug, schemaName: `s_${id}` }); // recorded before the row exists: cleanup knows it
      const was = s.id ? o.deletedThen?.get(s.id) : undefined;
      if (was) deletedAt.set(id, was);
      await makeScheduleSchema(client, { id, companyId, slug: s.slug, name: s.name });
      await fillFromPackage(client, s.backup, target, { afterReplace: hooks.afterReplace ? () => hooks.afterReplace!(i) : undefined });
      await hooks.afterSchedule?.(i);
    }
    await hooks.beforeFinal?.();

    let notAdmins: string[] = [];
    await client.query("BEGIN");
    try {
      // Card #760: the first-run lock first, then the same table lock as every ready flip (a directory
      // write, SHARE first, waits for this commit), then the first-run guard.
      await client.query(FIRST_RUN_LOCK_SQL);
      await client.query(`LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`);
      await assertFirstRunClosed(client);
      const ids = made.map((m) => m.id);
      const rows = (await client.query<{ id: string; status: string }>(`SELECT "id", "status" FROM yosched_dir."schedules" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, [ids])).rows;
      if (rows.length !== ids.length || rows.some((r) => r.status !== "provisioning")) throw new Error(`company ${companyId} is no longer being imported`);
      const c = (await client.query<{ status: string }>(`SELECT "status" FROM yosched_dir."companies" WHERE "id" = $1 FOR UPDATE`, [companyId])).rows[0];
      if (c?.status !== "importing") throw new Error(`company ${companyId} is no longer being imported`);
      // Still a server administrator: a role change runs in dirWrite, whose first lock waits on ours.
      const still = await client.query(`SELECT 1 FROM yosched_dir."logins" WHERE "id" = $1 AND "isServerAdmin" FOR KEY SHARE`, [o.importer.loginId]);
      if (!still.rowCount) throw new NotServerAdminError();
      // Card #753 D1: the re-added people, before the flip steps (which unlink any login that doesn't exist).
      for (const l of reAdd) {
        try {
          await client.query(`INSERT INTO yosched_dir."logins" ("id", "email", "name", "passwordHash", "totpSecret", "totpEnabled", "mustChangePassword", "isServerAdmin", "updatedAt")
            VALUES ($1, $2, $3, $4, $5, $6, $7, false, now())`, [l.id, l.email, l.name, l.passwordHash, l.totpSecret, l.totpEnabled, l.mustChangePassword]);
        } catch (e) {
          if ((e as { code?: string }).code === "23505") throw new ImportLoginTakenError(l.email);
          throw e;
        }
      }
      // Active now, inside this transaction: the flip steps' authority check needs an active company. Other
      // connections see it only at COMMIT, and a rollback puts 'importing' back.
      await client.query(`UPDATE yosched_dir."companies" SET "status" = 'active', "updatedAt" = now() WHERE "id" = $1`, [companyId]);
      await hooks.afterActivate?.();
      for (const [i, m] of made.entries()) {
        await flipStepsFor(client, m.id, m.schemaName, {
          companyId, creator: o.importer, defaultGroups: false,
          inFlip: async (cl, scheduleId) => {
            await hooks.inFlip?.(i);
            await recordGrants(cl, scheduleId, o.importer.loginId);
          },
        });
      }
      const added = await insertCompanyAdminsInFlip(client, companyId, adminTargets, o.importer.loginId);
      notAdmins = adminTargets.filter((t) => !added.includes(t));
      await client.query(`UPDATE yosched_dir."schedules" SET "status" = 'ready', "updatedAt" = now() WHERE "id" = ANY($1::text[])`, [ids]);
      for (const [id, at] of deletedAt) await client.query(`UPDATE yosched_dir."schedules" SET "deletedAt" = $2::timestamptz, "deletedWithCompany" = false WHERE "id" = $1`, [id, at]);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    }
    // From here the company is made: the cleanup below removes nothing of it (its steps match only a company
    // still importing and schedules still provisioning), and the re-added logins were made in that COMMIT.
    await hooks.afterCommit?.();
    // An administrator whose login was deleted since the matching: reported, like a person not linked.
    for (const a of pkg.companyAdmins) {
      const to = o.withAccess ? target.get(a) : undefined;
      if (to && notAdmins.includes(to)) { const l = byId.get(a)!; adminsNotLinked.push({ email: l.email, name: l.name, reason: "no login here" }); }
    }
    return { companyId, slug: o.slug, schedules: made, notLinked: [...notLinked.values()], adminsNotLinked, reAdded: reAdd.map((l) => ({ email: l.email, name: l.name })), keptHere, signIns };
  } catch (e) {
    console.error(`[schedules] importing company "${o.slug}" failed: ${e instanceof Error ? e.message : String(e)}`);
    if (companyMade) await removeFailedImport(client, companyId, made.map((m) => m.id));
    throw e;
  } finally {
    clearTimeout(timer);
    await unlockProvisioning(client).catch(() => {});
    await client.end().catch(() => {});
    await listSchedules({ fresh: true }).catch(() => {});
  }
}

/** Remove what a failed import made: every schedule (still provisioning; guarded), then the company (still
 *  importing and empty; guarded). On the run's own client while it lives, else on a fresh one. A failure
 *  here is logged; the startup cleanup retries it. */
async function removeFailedImport(client: import("pg").Client, companyId: string, ids: string[]): Promise<void> {
  const clean = async (c: import("pg").Client) => {
    for (const id of ids) await dropFailedProvisioning(c, id);
    await dropFailedCompany(c, companyId);
  };
  try {
    await clean(client);
  } catch {
    const fresh = await provisioningClient().catch(() => null);
    try {
      if (fresh) await clean(fresh);
    } catch (c) {
      console.error(`[schedules] cleanup of company ${companyId} failed (the startup cleanup retries): ${c instanceof Error ? c.message : String(c)}`);
    } finally {
      await fresh?.end().catch(() => {});
    }
  }
}
