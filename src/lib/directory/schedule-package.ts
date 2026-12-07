// Card #612 S5a: a schedule package moves one schedule to another server. Export reads the schedule as a
// backup reads it (readSourceSnapshot, shared with Copy) and adds who its people are (email and name only:
// sign-in details never leave the server, owner decision #87). Import always makes a NEW schedule in a
// company the importer manages, filled the way Copy fills one; it never overwrites a schedule.
//
// The file is the format-1 envelope (a passphrase), with { kind: "schedule-package" }: every older
// restore path refuses an object with a kind, so an older YoSched can't restore it over a schedule.

import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { encrypt, decrypt } from "@/lib/crypto";
import { appliedMigrations, readCatalog, replaceAll, type Db, type SecretCodec } from "@/lib/backup/engine";
import { BackupConflictError, BackupFileError, decodeBackup, encodeBackup } from "@/lib/backup/format";
import { EXCLUDED_TABLES, SERVER_BACKUP_KIND, SERVER_BACKUP_REFUSAL, validatePayload, type BackupPayload } from "@/lib/backup/tables";
import { backupFileName } from "@/lib/backup/reminder";
import { dirPrisma } from "./client";
import { findLoginByEmail } from "./logins";
import { loginMayBeGranted } from "./access";
import { readSourceSnapshot } from "./copy-schedule";
import { provisionSchedule } from "./provision";
import { SCHEDULE_MIGRATIONS } from "./schedule-migrations.generated";
import { ScheduleDeletedError } from "./deleted-errors";

export const PACKAGE_KIND = "schedule-package";
export type PackageLogin = { id: string; email: string | null; name: string };
export type PackageSource = { companySlug: string; companyName: string; scheduleSlug: string; scheduleName: string };
export type SchedulePackage = {
  kind: typeof PACKAGE_KIND;
  packageFormat: 1;
  appVersion: string;
  createdAt: string;
  source: PackageSource;
  /** The logins this schedule's users rows name: who they are, never how they sign in. */
  logins: PackageLogin[];
  backup: BackupPayload;
};
export type NotLinked = { email: string | null; name: string; reason: "no login here" | "not chosen" | "not allowed here" };

const secrets: SecretCodec = { reveal: decrypt, protect: encrypt };
const SHAPE = "The schedule package's contents are not in the expected shape";
const fail = (m: string): never => { throw new BackupFileError(m); };
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: string[]) => Object.keys(o).length === keys.length && keys.every((k) => k in o);

/** The source schedule's company or schedule is missing, or the schedule isn't ready. */
export class PackageSourceError extends Error {
  constructor() { super("Choose a schedule to export."); this.name = "PackageSourceError"; }
}

// --- Export ---

/** The package of one schedule. The actor needs what a backup of it needs (readSourceSnapshot); the
 *  caller checks the company authority. Links to a login deleted since the snapshot are cleared in the
 *  package (the row stays, unlinked), and the SMTP password stays on this server. */
export async function buildPackage(o: { scheduleId: string; actorLoginId: string }, hooks: { afterSnapshot?: () => Promise<void> } = {}): Promise<SchedulePackage> {
  const s = await dirPrisma().schedule.findUnique({ where: { id: o.scheduleId }, select: { slug: true, name: true, status: true, deletedAt: true, company: { select: { slug: true, name: true, deletedAt: true } } } });
  if (!s || s.status !== "ready") throw new PackageSourceError();
  if (s.deletedAt || s.company.deletedAt) throw new ScheduleDeletedError(); // card #719: restore it first
  const backup = await readSourceSnapshot(o.scheduleId, o.actorLoginId);
  await hooks.afterSnapshot?.();

  const users = backup.tables.users ?? [];
  const ids = [...new Set(users.map((u) => u.loginId).filter((x): x is string => typeof x === "string"))].sort();
  const found = await dirPrisma().login.findMany({ where: { id: { in: ids } }, select: { id: true, email: true, name: true }, orderBy: { id: "asc" } });
  const known = new Set(found.map((l) => l.id));
  // A login deleted after the snapshot: its row travels unlinked, so the package passes its own validator.
  backup.tables.users = users.map((u) => (typeof u.loginId === "string" && !known.has(u.loginId) ? { ...u, loginId: null } : u));
  // The SMTP password is a secret of this server: it never travels. The mail settings arrive switched off
  // until someone there enters the password again.
  if (backup.tables.email_settings) {
    backup.tables.email_settings = backup.tables.email_settings.map((r) => (r.password ? { ...r, password: null, enabled: false } : { ...r, password: null }));
  }
  return {
    kind: PACKAGE_KIND,
    packageFormat: 1,
    appVersion: process.env.YOSCHED_VERSION ?? "",
    createdAt: new Date().toISOString(),
    source: { companySlug: s.company.slug, companyName: s.company.name, scheduleSlug: s.slug, scheduleName: s.name },
    logins: found.map((l) => ({ id: l.id, email: l.email, name: l.name })),
    backup,
  };
}

/** The package file (format 1, the passphrase) and its file name. Not the schedule's backup: the
 *  schedule's "last backed up" is left as it is. */
export async function exportPackage(o: { scheduleId: string; actorLoginId: string; passphrase: string }): Promise<{ bytes: Buffer; fileName: string }> {
  const pkg = await buildPackage(o);
  const bytes = await encodeBackup(pkg, o.passphrase);
  // "YoSched backup <date> UTC.yosched-backup" → "YoSched schedule <company>-<schedule> <date> UTC.yosched-backup"
  return { bytes, fileName: backupFileName(new Date(pkg.createdAt)).replace(/^YoSched backup /, `YoSched schedule ${pkg.source.companySlug}-${pkg.source.scheduleSlug} `) };
}

// --- Checking a file ---

const CREDENTIAL_COLUMNS = ["passwordHash", "totpSecret", "email"] as const;

/** Check a decoded file is a schedule package this build can import, BEFORE anything is made. Damage →
 *  BackupFileError (422); another build's migrations → BackupConflictError (409). The rows themselves are
 *  checked against the new schema's catalog by validatePayload during the import. */
export function validatePackage(raw: unknown): SchedulePackage {
  if (!isObj(raw)) fail(SHAPE);
  const p = raw as Record<string, unknown>;
  if (p.kind === "directory") fail("This is a logins backup, not a schedule package.");
  if (!("kind" in p)) fail("This is a schedule backup, not a schedule package. Restore it on that schedule's backup page instead.");
  if (p.kind === "company-package") fail("This is a company package, not a schedule package. Import it as a new company on this server's page under Admin › Servers."); // card #612 S5b
  if (p.kind === SERVER_BACKUP_KIND) fail(SERVER_BACKUP_REFUSAL); // card #753 E1
  if (p.kind !== PACKAGE_KIND) fail(SHAPE);
  if (typeof p.packageFormat === "number" && p.packageFormat > 1) throw new BackupConflictError("This schedule package was made by a newer YoSched. Update this server first, then import it.");
  if (!exactKeys(p, ["kind", "packageFormat", "appVersion", "createdAt", "source", "logins", "backup"]) || p.packageFormat !== 1) fail(SHAPE);
  if (typeof p.appVersion !== "string" || typeof p.createdAt !== "string") fail(SHAPE);
  const src = p.source;
  if (!isObj(src) || !exactKeys(src, ["companySlug", "companyName", "scheduleSlug", "scheduleName"]) || Object.values(src).some((v) => typeof v !== "string" || v.length > 200)) fail(SHAPE);

  const ids = checkPackageLogins(p.logins, SCHEDULE_WORDS);
  const named = checkPackageBackup(p.backup, ids, SCHEDULE_WORDS);
  if ([...ids].some((id) => !named.has(id))) fail("The schedule package lists a person no user in it names");
  return p as unknown as SchedulePackage;
}

/** What a file holds and how many of its people have a login here, changing nothing. */
export async function checkPackage(bytes: Buffer, passphrase: string): Promise<{ source: PackageSource; createdAt: string; appVersion: string; counts: Record<string, number>; logins: number; matchedHere: number }> {
  const pkg = validatePackage(await decodeBackup(bytes, passphrase));
  let matchedHere = 0;
  for (const l of pkg.logins) if (l.email !== null && (await findLoginByEmail(l.email))) matchedHere++;
  return { source: pkg.source, createdAt: pkg.createdAt, appVersion: pkg.appVersion, counts: pkg.backup.counts, logins: pkg.logins.length, matchedHere };
}

/** Card #612 S5b: the words a package's messages use, so the schedule package's stay exactly as they were
 *  and a company package's name the schedule. */
export type PackageWords = { owner: string; it: string; the: string; kind: string; again: string };
export const SCHEDULE_WORDS: PackageWords = { owner: "The schedule package's", it: "The schedule package", the: "the schedule package", kind: "schedule package", again: "the schedule" };

/** The package's people: each {id, email, name}, no id or email twice. Returns the ids. */
export function checkPackageLogins(raw: unknown, w: PackageWords): Set<string> {
  if (!Array.isArray(raw)) fail(`${w.owner} contents are not in the expected shape`);
  const ids = new Set<string>();
  const emails = new Set<string>();
  for (const l of raw as unknown[]) {
    if (!isObj(l) || !exactKeys(l, ["id", "email", "name"])) fail(`${w.owner} people are damaged`);
    const e = l as Record<string, unknown>;
    if (typeof e.id !== "string" || !e.id || e.id.length > 64 || typeof e.name !== "string" || e.name.length > 200) fail(`${w.owner} people are damaged`);
    if (e.email !== null && (typeof e.email !== "string" || !e.email || e.email.length > 320)) fail(`${w.owner} people are damaged`);
    if (ids.has(e.id as string)) fail(`${w.it} lists a person twice`);
    ids.add(e.id as string);
    if (typeof e.email === "string") {
      if (emails.has(e.email)) fail(`${w.it} lists one email for two people`);
      emails.add(e.email);
    }
  }
  return ids;
}

/** Card #753 E1: which schedule migrations a package's data may have. "exact": this build's (an import makes a
 *  new schedule, whose data migrations would not run on older rows). "notNewer": none this build lacks, older
 *  accepted (a restore IN PLACE, as a schedule's own backup restores; each payload is then checked against the
 *  target's own tables). */
export type MigrationRule = "exact" | "notNewer";

/** One schedule's data in a package, checked as validatePayload will check it during the import (card #672),
 *  plus: this build's migrations (by `rule`), no sign-in details, and every linked login listed in `ids`.
 *  Returns the login ids its users rows name. */
export function checkPackageBackup(b: unknown, ids: Set<string>, w: PackageWords, rule: MigrationRule = "exact"): Set<string> {
  const shape = `${w.owner} contents are not in the expected shape`;
  if (!isObj(b) || b.format !== 2 || !isObj(b.tables) || !Array.isArray(b.migrations) || b.migrations.some((m) => typeof m !== "string")) fail(shape);
  const backup = b as unknown as BackupPayload;
  if (!isObj(backup.counts as unknown)) fail(shape);
  for (const [name, rows] of Object.entries(backup.tables)) {
    if (!Array.isArray(rows)) fail(`${w.owner} ${name} table is damaged`);
    if (backup.counts[name] !== rows.length) fail(`${w.owner} ${name} table is incomplete`);
  }
  if (Object.keys(backup.counts).some((n) => !(n in backup.tables) && !(EXCLUDED_TABLES as readonly string[]).includes(n))) {
    fail(`${w.it} is incomplete: a table listed in it is missing`);
  }
  // Exactly this build's migrations: an older schedule's data migrations would not run on rows imported here.
  const want = SCHEDULE_MIGRATIONS.map((m) => m.name);
  const known = new Set(want);
  if (backup.migrations.some((m) => !known.has(m))) {
    throw new BackupConflictError(`This ${w.kind} was made by a newer YoSched. Update this server first, then import it.`);
  }
  if (rule === "exact" && (backup.migrations.length !== want.length || backup.migrations.some((m, i) => m !== want[i]))) {
    throw new BackupConflictError(`This ${w.kind} was made by an older YoSched. Update the other server first, then export ${w.again} again.`);
  }
  const users = backup.tables.users;
  if (!Array.isArray(users)) fail(shape);
  const named = new Set<string>();
  for (const u of users) {
    if (!isObj(u)) fail(`${w.owner} users are damaged`);
    for (const c of CREDENTIAL_COLUMNS) if (u[c] !== undefined && u[c] !== null && u[c] !== "") fail(`${w.it} holds sign-in details, which a package never carries`);
    if (u.loginId !== null && u.loginId !== undefined) {
      if (typeof u.loginId !== "string") fail(`${w.owner} users are damaged`);
      if (!ids.has(u.loginId as string)) fail(`A user in ${w.the} names a person it doesn't list`);
      named.add(u.loginId as string);
    }
  }
  return named;
}

/** Card #612 S5b: the people of a package matched to logins here, the one rule for a schedule and a company
 *  import. With access, each person is matched to the login here whose email is EXACTLY theirs (as sign-in
 *  finds it), if that login may be given access; without, only the importer's own email matches. */
export async function mapPackageLogins(logins: PackageLogin[], withAccess: boolean, importerLoginId: string): Promise<{ target: Map<string, string>; notLinked: Map<string, NotLinked> }> {
  const importerEmail = (await dirPrisma().login.findUnique({ where: { id: importerLoginId }, select: { email: true } }))?.email ?? null;
  const target = new Map<string, string>(); // the package's login id → the login here
  const notLinked = new Map<string, NotLinked>(); // the package's login id → why it isn't linked
  for (const l of logins) {
    if (withAccess) {
      const here = l.email === null ? null : await findLoginByEmail(l.email);
      if (!here) notLinked.set(l.id, { email: l.email, name: l.name, reason: "no login here" });
      else if (!loginMayBeGranted(here)) notLinked.set(l.id, { email: l.email, name: l.name, reason: "not allowed here" });
      else target.set(l.id, here.id);
    } else if (l.email !== null && l.email === importerEmail) {
      target.set(l.id, importerLoginId); // the importer keeps their own row (and its staff link)
    } else {
      notLinked.set(l.id, { email: l.email, name: l.name, reason: "not chosen" });
    }
  }
  return { target, notLinked };
}

/** Card #612 S5b: fill a new schedule's schema (search_path = it, on the provisioning client) from a package's
 *  data, in its own transaction: every table, the backup key cleared, every link rewritten to the login here
 *  (`target`), and every row left unlinked made inactive. S5a's fill, shared with the company import. */
export async function fillFromPackage(client: Client, backup: BackupPayload, target: Map<string, string>, hooks: { afterReplace?: () => Promise<void> } = {}): Promise<void> {
  const db: Db = {
    query: async <T,>(sql: string, ...p: unknown[]) => (await client.query(sql, p)).rows as T[],
    exec: async (sql: string, ...p: unknown[]) => (await client.query(sql, p)).rowCount ?? 0,
  };
  await client.query("BEGIN");
  try {
    const catalog = await readCatalog(db);
    validatePayload(backup, catalog, await appliedMigrations(db));
    await replaceAll(db, catalog, backup, secrets, async () => {});
    await hooks.afterReplace?.();
    // The new schedule never backs up with the other server's key. Card #796 S5: its automatic backup is on and nobody's choice yet.
    await db.exec(`UPDATE "backup_settings" SET "autoEnabled" = true, "autoChosenAt" = NULL, "publicKey" = NULL, "keyId" = NULL, "keyCreatedAt" = NULL, "verifiedAt" = NULL,
      "pendingPublicKey" = NULL, "pendingKeyId" = NULL, "pendingKeyCreatedAt" = NULL, "updatedAt" = now()`);
    // The package's login ids are the other server's: every link is rewritten. In two steps, because
    // users.loginId is unique and a new id may be another row's old one.
    const linked = await db.query<{ id: string; loginId: string }>(`SELECT "id", "loginId" FROM "users" WHERE "loginId" IS NOT NULL`);
    await db.exec(`UPDATE "users" SET "loginId" = NULL, "updatedAt" = now() WHERE "loginId" IS NOT NULL`);
    for (const r of linked) {
      const to = target.get(r.loginId);
      if (to) await db.exec(`UPDATE "users" SET "loginId" = $1, "updatedAt" = now() WHERE "id" = $2`, to, r.id);
    }
    await db.exec(`UPDATE "users" SET "isActive" = false, "updatedAt" = now() WHERE "loginId" IS NULL AND "isActive"`);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** Card #612 S5b: inside the ready flip (search_path = the new schema), one access entry (a grant) per link
 *  that stands, other than the importer's own. Links to logins deleted since the matching were already
 *  cleared by the flip. */
export async function recordGrants(client: Client, scheduleId: string, importerLoginId: string): Promise<void> {
  const rows = (await client.query<{ loginId: string; groupName: string }>(
    `SELECT u."loginId", g."name" AS "groupName" FROM "users" u JOIN "groups" g ON g."id" = u."groupId"
      WHERE u."loginId" IS NOT NULL AND u."loginId" <> $1 ORDER BY u."loginId"`, [importerLoginId])).rows;
  for (const r of rows) {
    await client.query(`INSERT INTO yosched_dir."access_log" ("id", "actorLoginId", "scheduleId", "targetLoginId", "action", "groupName") VALUES ($1, $2, $3, $4, 'grant', $5)`,
      [randomUUID(), importerLoginId, scheduleId, r.loginId, r.groupName]);
  }
}

// --- Import ---

export type ImportHooks = {
  /** Tests: after the people were matched, before the schedule is made. */
  afterMapping?: () => Promise<void>;
  /** Tests: after the rows were written, inside the fill transaction. */
  afterReplace?: () => Promise<void>;
  /** Tests: inside the ready flip, before the access records are written. */
  inFlip?: () => Promise<void>;
};

/** Make a new schedule in `companyId` from a package. With access, each person is linked to the login here
 *  whose email is EXACTLY theirs (as sign-in finds it), if that login may be given access (the rule manage
 *  access uses); without, only the creator's own row is linked. Everyone else keeps their row, unlinked and
 *  inactive, and is listed. The ready flip rechecks the creator's authority, unlinks any login deleted
 *  since the matching, and records one access entry (a grant) per link. Any failure removes the schedule. */
export async function importPackage(
  o: { bytes: Buffer; passphrase: string; companyId: string; name: string; slug: string; withAccess: boolean; creator: { loginId: string; name: string } },
  hooks: ImportHooks = {},
): Promise<{ id: string; schemaName: string; notLinked: NotLinked[] }> {
  const pkg = validatePackage(await decodeBackup(o.bytes, o.passphrase));

  const { target, notLinked } = await mapPackageLogins(pkg.logins, o.withAccess, o.creator.loginId);
  await hooks.afterMapping?.();

  const made = await provisionSchedule({ companyId: o.companyId, name: o.name, slug: o.slug, creator: o.creator }, {
    keepGroups: true,
    beforeFlip: async (client) => fillFromPackage(client, pkg.backup, target, { afterReplace: hooks.afterReplace }),
    inFlip: async (client, scheduleId) => {
      await hooks.inFlip?.();
      await recordGrants(client, scheduleId, o.creator.loginId);
    },
  });
  return { ...made, notLinked: [...notLinked.values()] };
}
