// Card #612 S5b: a company package moves a whole company (every schedule and the company's administrators) to
// another server in one file. Export refuses unless the exporter can back up EVERY schedule (a partial package
// would silently lose schedules). Import is for server administrators only and is all or nothing: the
// provisioning lock is held for the whole run, the company is 'importing' and every schedule 'provisioning'
// until ONE final transaction makes them all active and ready; any failure removes everything it made.
//
// The file is the format-1 envelope (a passphrase), with { kind: "company-package" }: every older restore
// path refuses an object with a kind, and the schedule importer names it.

import { decodeBackup, encodeBackup, BackupFileError, BackupConflictError } from "@/lib/backup/format";
import { backupFileName } from "@/lib/backup/reminder";
import type { BackupPayload } from "@/lib/backup/tables";
import { checkScheduleInput } from "./schedule-input";
import { dirPrisma } from "./client";
import { findLoginByEmail } from "./logins";
import { CopyNotAllowedError, CopySourceVersionError, readSourceSnapshot } from "./copy-schedule";
import { CompanySlugTakenError, insertCompanyAdminsInFlip } from "./company-admin";
import {
  assertFirstRunClosed, dropFailedCompany, dropFailedProvisioning, firstScheduleEmpty, flipStepsFor, lockProvisioning, makeScheduleSchema, newScheduleId,
  provisioningClient, unlockProvisioning, PROVISION_TIMEOUT_MS,
} from "./provision";
import { listSchedules } from "./schedules";
import { COMPANY_DELETED } from "./deleted-errors";
import {
  checkPackageBackup, checkPackageLogins, fillFromPackage, mapPackageLogins, recordGrants,
  type NotLinked, type PackageLogin, type PackageWords,
} from "./schedule-package";

export const COMPANY_PACKAGE_KIND = "company-package";
/** A file-format bound (not a setting): the most schedules one company package carries. */
export const MAX_COMPANY_SCHEDULES = 50;

export type CompanyPackageSchedule = { slug: string; name: string; backup: BackupPayload };
export type CompanyPackage = {
  kind: typeof COMPANY_PACKAGE_KIND;
  packageFormat: 1;
  appVersion: string;
  createdAt: string;
  company: { slug: string; name: string };
  /** Every login a schedule's users rows name, plus every company administrator: who they are, never how
   *  they sign in. */
  logins: PackageLogin[];
  /** Ids into logins. */
  companyAdmins: string[];
  schedules: CompanyPackageSchedule[];
};

/** A refusal of an export, with its HTTP status. */
export class CompanyExportError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "CompanyExportError"; }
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
    schedules.push({ slug: s.slug, name: s.name, backup });
  }
  await hooks.afterSnapshots?.();

  const admins = await dirPrisma().$queryRawUnsafe<{ loginId: string }[]>(
    `SELECT "loginId" FROM yosched_dir."company_admins" WHERE "companyId" = $1 ORDER BY "loginId"`, o.companyId);
  const ids = new Set<string>(admins.map((a) => a.loginId));
  for (const s of schedules) for (const u of s.backup.tables.users ?? []) if (typeof u.loginId === "string") ids.add(u.loginId);
  const found = await dirPrisma().login.findMany({ where: { id: { in: [...ids].sort() } }, select: { id: true, email: true, name: true }, orderBy: { id: "asc" } });
  const known = new Set(found.map((l) => l.id));
  for (const s of schedules) {
    const t = s.backup.tables;
    // A login deleted since the snapshot: its rows travel unlinked, so the package passes its own validator.
    t.users = (t.users ?? []).map((u) => (typeof u.loginId === "string" && !known.has(u.loginId) ? { ...u, loginId: null } : u));
    // The SMTP password is a secret of this server: it never travels; the mail settings arrive switched off.
    if (t.email_settings) t.email_settings = t.email_settings.map((r) => (r.password ? { ...r, password: null, enabled: false } : { ...r, password: null }));
  }
  const pkg: CompanyPackage = {
    kind: COMPANY_PACKAGE_KIND,
    packageFormat: 1,
    appVersion: process.env.YOSCHED_VERSION ?? "",
    createdAt: new Date().toISOString(),
    company: { slug: company.slug, name: company.name },
    logins: found.map((l) => ({ id: l.id, email: l.email, name: l.name })),
    companyAdmins: admins.map((a) => a.loginId).filter((id) => known.has(id)),
    schedules,
  };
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

/** The package file (format 1, the passphrase) and its file name. */
export async function exportCompanyPackage(o: { companyId: string; actorLoginId: string; passphrase: string }, hooks: CompanyExportHooks = {}): Promise<{ bytes: Buffer; fileName: string }> {
  const pkg = await buildCompanyPackage(o, hooks);
  let bytes: Buffer;
  try {
    bytes = await encodeBackup(pkg, o.passphrase);
  } catch (e) {
    if (e instanceof BackupFileError && /too large/.test(e.message)) throw new CompanyExportError(TOO_LARGE, 422);
    throw e;
  }
  return { bytes, fileName: backupFileName(new Date(pkg.createdAt)).replace(/^YoSched backup /, `YoSched company ${pkg.company.slug} `) };
}

// --- Checking a file ---

/** Check a decoded file is a company package this build can import, BEFORE anything is made. Damage →
 *  BackupFileError (422); another build → BackupConflictError (409). Each schedule's data gets exactly the
 *  schedule package's checks (checkPackageBackup). */
export function validateCompanyPackage(raw: unknown): CompanyPackage {
  if (!isObj(raw)) fail(SHAPE);
  const p = raw as Record<string, unknown>;
  if (p.kind === "directory") fail("This is a logins backup, not a company package.");
  if (!("kind" in p)) fail("This is a schedule backup, not a company package. Restore it on that schedule's backup page instead.");
  if (p.kind === "schedule-package") fail("This is a schedule package, not a company package. Import it as a new schedule in a company instead.");
  if (p.kind !== COMPANY_PACKAGE_KIND) fail(SHAPE);
  if (typeof p.packageFormat === "number" && p.packageFormat > 1) throw new BackupConflictError("This company package was made by a newer YoSched. Update this server first, then import it.");
  if (!exactKeys(p, ["kind", "packageFormat", "appVersion", "createdAt", "company", "logins", "companyAdmins", "schedules"]) || p.packageFormat !== 1) fail(SHAPE);
  if (typeof p.appVersion !== "string" || typeof p.createdAt !== "string") fail(SHAPE);
  const c = p.company;
  if (!isObj(c) || !exactKeys(c, ["slug", "name"]) || Object.values(c).some((v) => typeof v !== "string" || v.length > 200)) fail(SHAPE);

  const ids = checkPackageLogins(p.logins, COMPANY_WORDS);
  if (!Array.isArray(p.companyAdmins)) fail(SHAPE);
  const admins = new Set<string>();
  for (const a of p.companyAdmins as unknown[]) {
    if (typeof a !== "string" || !ids.has(a)) fail("The company package names an administrator it doesn't list");
    if (admins.has(a as string)) fail("The company package lists an administrator twice");
    admins.add(a as string);
  }

  if (!Array.isArray(p.schedules)) fail(SHAPE);
  const list = p.schedules as unknown[];
  if (list.length > MAX_COMPANY_SCHEDULES) fail(`The company package has more than ${MAX_COMPANY_SCHEDULES} schedules`);
  const slugs = new Set<string>();
  const named = new Set<string>(admins);
  for (const s of list) {
    if (!isObj(s) || !exactKeys(s, ["slug", "name", "backup"]) || typeof s.slug !== "string" || typeof s.name !== "string") fail("The company package's schedules are damaged");
    const slug = (s as { slug: string }).slug;
    const checked = checkScheduleInput({ name: "x", slug });
    if ("error" in checked || checked.slug !== slug) fail(`The company package has a schedule address that can't be used here: "${slug}"`);
    if (slugs.has(slug)) fail(`The company package has two schedules at the address "${slug}"`);
    slugs.add(slug);
    const name = (s as { name: string }).name;
    if (!name.trim() || name.length > 100) fail(`The company package's schedule "${slug}" has no usable name`);
    for (const id of checkPackageBackup((s as { backup: unknown }).backup, ids, scheduleWords(slug))) named.add(id);
  }
  // Referenced ⇔ listed: the package lists nobody that no schedule or administrator role names.
  if ([...ids].some((id) => !named.has(id))) fail("The company package lists a person no schedule or administrator in it names");
  return p as unknown as CompanyPackage;
}

/** What a file holds and how many of its people have a login here, changing nothing. */
export async function checkCompanyPackage(bytes: Buffer, passphrase: string): Promise<{
  company: { slug: string; name: string }; createdAt: string; appVersion: string;
  schedules: { slug: string; name: string; counts: Record<string, number> }[];
  logins: number; matchedHere: number; companyAdmins: number; companyAdminsMatchedHere: number;
}> {
  const pkg = validateCompanyPackage(await decodeBackup(bytes, passphrase));
  const here = new Set<string>();
  for (const l of pkg.logins) if (l.email !== null && (await findLoginByEmail(l.email))) here.add(l.id);
  return {
    company: pkg.company, createdAt: pkg.createdAt, appVersion: pkg.appVersion,
    schedules: pkg.schedules.map((s) => ({ slug: s.slug, name: s.name, counts: s.backup.counts })),
    logins: pkg.logins.length, matchedHere: here.size,
    companyAdmins: pkg.companyAdmins.length, companyAdminsMatchedHere: pkg.companyAdmins.filter((id) => here.has(id)).length,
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
};

export type CompanyImportResult = {
  companyId: string; slug: string;
  schedules: { id: string; slug: string; schemaName: string }[];
  notLinked: NotLinked[]; adminsNotLinked: NotLinked[];
};

/** Make a NEW company (name and slug chosen here) from a company package: every schedule, filled as a schedule
 *  import fills one, and the company administrators matched as its people are. A server administrator only.
 *  All or nothing: nothing is visible until the final transaction commits, and any failure removes it all. */
export async function importCompanyPackage(
  o: { bytes: Buffer; passphrase: string; name: string; slug: string; withAccess: boolean; importer: { loginId: string; name: string } },
  hooks: CompanyImportHooks = {},
): Promise<CompanyImportResult> {
  const me = await dirPrisma().login.findUnique({ where: { id: o.importer.loginId }, select: { isServerAdmin: true } });
  if (!me?.isServerAdmin) throw new NotServerAdminError();
  const pkg = validateCompanyPackage(await decodeBackup(o.bytes, o.passphrase));

  const { target, notLinked } = await mapPackageLogins(pkg.logins, o.withAccess, o.importer.loginId);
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
      await makeScheduleSchema(client, { id, companyId, slug: s.slug, name: s.name });
      await fillFromPackage(client, s.backup, target, { afterReplace: hooks.afterReplace ? () => hooks.afterReplace!(i) : undefined });
      await hooks.afterSchedule?.(i);
    }
    await hooks.beforeFinal?.();

    let notAdmins: string[] = [];
    await client.query("BEGIN");
    try {
      // Card #686: the first-run guard reads the first schedule's tables before the schedules lock.
      const firstEmpty = await firstScheduleEmpty(client);
      // The same first lock as every ready flip: a directory write (SHARE first) waits for this commit.
      await client.query(`LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`);
      await assertFirstRunClosed(client, firstEmpty);
      const ids = made.map((m) => m.id);
      const rows = (await client.query<{ id: string; status: string }>(`SELECT "id", "status" FROM yosched_dir."schedules" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, [ids])).rows;
      if (rows.length !== ids.length || rows.some((r) => r.status !== "provisioning")) throw new Error(`company ${companyId} is no longer being imported`);
      const c = (await client.query<{ status: string }>(`SELECT "status" FROM yosched_dir."companies" WHERE "id" = $1 FOR UPDATE`, [companyId])).rows[0];
      if (c?.status !== "importing") throw new Error(`company ${companyId} is no longer being imported`);
      // Still a server administrator: a role change runs in dirWrite, whose first lock waits on ours.
      const still = await client.query(`SELECT 1 FROM yosched_dir."logins" WHERE "id" = $1 AND "isServerAdmin" FOR KEY SHARE`, [o.importer.loginId]);
      if (!still.rowCount) throw new NotServerAdminError();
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
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    }
    // An administrator whose login was deleted since the matching: reported, like a person not linked.
    for (const a of pkg.companyAdmins) {
      const to = o.withAccess ? target.get(a) : undefined;
      if (to && notAdmins.includes(to)) { const l = byId.get(a)!; adminsNotLinked.push({ email: l.email, name: l.name, reason: "no login here" }); }
    }
    return { companyId, slug: o.slug, schedules: made, notLinked: [...notLinked.values()], adminsNotLinked };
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
