// Card #612 S5a: a schedule package moves one schedule to another server. Export reads the schedule as a
// backup reads it (readSourceSnapshot, shared with Copy) and adds who its people are (email and name only:
// sign-in details never leave the server, owner decision #87). Import always makes a NEW schedule in a
// company the importer manages, filled the way Copy fills one; it never overwrites a schedule.
//
// The file is the format-1 envelope (a passphrase), with { kind: "schedule-package" }: every older
// restore path refuses an object with a kind, so an older YoSched can't restore it over a schedule.

import { randomUUID } from "node:crypto";
import { encrypt, decrypt } from "@/lib/crypto";
import { appliedMigrations, readCatalog, replaceAll, type Db, type SecretCodec } from "@/lib/backup/engine";
import { BackupConflictError, BackupFileError, decodeBackup, encodeBackup } from "@/lib/backup/format";
import { EXCLUDED_TABLES, validatePayload, type BackupPayload } from "@/lib/backup/tables";
import { backupFileName } from "@/lib/backup/reminder";
import { dirPrisma } from "./client";
import { findLoginByEmail } from "./logins";
import { loginMayBeGranted } from "./access";
import { readSourceSnapshot } from "./copy-schedule";
import { provisionSchedule } from "./provision";
import { SCHEDULE_MIGRATIONS } from "./schedule-migrations.generated";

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
  const s = await dirPrisma().schedule.findUnique({ where: { id: o.scheduleId }, select: { slug: true, name: true, status: true, company: { select: { slug: true, name: true } } } });
  if (!s || s.status !== "ready") throw new PackageSourceError();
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
  if (p.kind !== PACKAGE_KIND) fail(SHAPE);
  if (typeof p.packageFormat === "number" && p.packageFormat > 1) throw new BackupConflictError("This schedule package was made by a newer YoSched. Update this server first, then import it.");
  if (!exactKeys(p, ["kind", "packageFormat", "appVersion", "createdAt", "source", "logins", "backup"]) || p.packageFormat !== 1) fail(SHAPE);
  if (typeof p.appVersion !== "string" || typeof p.createdAt !== "string") fail(SHAPE);
  const src = p.source;
  if (!isObj(src) || !exactKeys(src, ["companySlug", "companyName", "scheduleSlug", "scheduleName"]) || Object.values(src).some((v) => typeof v !== "string" || v.length > 200)) fail(SHAPE);

  if (!Array.isArray(p.logins)) fail(SHAPE);
  const ids = new Set<string>();
  const emails = new Set<string>();
  for (const l of p.logins as unknown[]) {
    if (!isObj(l) || !exactKeys(l, ["id", "email", "name"])) fail("The schedule package's people are damaged");
    const e = l as Record<string, unknown>;
    if (typeof e.id !== "string" || !e.id || e.id.length > 64 || typeof e.name !== "string" || e.name.length > 200) fail("The schedule package's people are damaged");
    if (e.email !== null && (typeof e.email !== "string" || !e.email || e.email.length > 320)) fail("The schedule package's people are damaged");
    if (ids.has(e.id as string)) fail("The schedule package lists a person twice");
    ids.add(e.id as string);
    if (typeof e.email === "string") {
      if (emails.has(e.email)) fail("The schedule package lists one email for two people");
      emails.add(e.email);
    }
  }

  const b = p.backup;
  if (!isObj(b) || b.format !== 2 || !isObj(b.tables) || !Array.isArray(b.migrations) || b.migrations.some((m) => typeof m !== "string")) fail(SHAPE);
  const backup = b as unknown as BackupPayload;
  // Card #672: the table-level checks validatePayload makes, so Check refuses what Import refuses.
  if (!isObj(backup.counts as unknown)) fail(SHAPE);
  for (const [name, rows] of Object.entries(backup.tables)) {
    if (!Array.isArray(rows)) fail(`The schedule package's ${name} table is damaged`);
    if (backup.counts[name] !== rows.length) fail(`The schedule package's ${name} table is incomplete`);
  }
  if (Object.keys(backup.counts).some((n) => !(n in backup.tables) && !(EXCLUDED_TABLES as readonly string[]).includes(n))) {
    fail("The schedule package is incomplete: a table listed in it is missing");
  }
  // Exactly this build's migrations: an older schedule's data migrations would not run on rows imported here.
  const want = SCHEDULE_MIGRATIONS.map((m) => m.name);
  const known = new Set(want);
  if (backup.migrations.some((m) => !known.has(m))) {
    throw new BackupConflictError("This schedule package was made by a newer YoSched. Update this server first, then import it.");
  }
  if (backup.migrations.length !== want.length || backup.migrations.some((m, i) => m !== want[i])) {
    throw new BackupConflictError("This schedule package was made by an older YoSched. Update the other server first, then export the schedule again.");
  }

  const users = backup.tables.users;
  if (!Array.isArray(users)) fail(SHAPE);
  const named = new Set<string>();
  for (const u of users) {
    if (!isObj(u)) fail("The schedule package's users are damaged");
    for (const c of CREDENTIAL_COLUMNS) if (u[c] !== undefined && u[c] !== null && u[c] !== "") fail("The schedule package holds sign-in details, which a package never carries");
    if (u.loginId !== null && u.loginId !== undefined) {
      if (typeof u.loginId !== "string") fail("The schedule package's users are damaged");
      if (!ids.has(u.loginId as string)) fail("A user in the schedule package names a person it doesn't list");
      named.add(u.loginId as string);
    }
  }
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

  const creatorEmail = (await dirPrisma().login.findUnique({ where: { id: o.creator.loginId }, select: { email: true } }))?.email ?? null;
  const target = new Map<string, string>(); // the package's login id → the login here
  const notLinked: NotLinked[] = [];
  for (const l of pkg.logins) {
    if (o.withAccess) {
      const here = l.email === null ? null : await findLoginByEmail(l.email);
      if (!here) notLinked.push({ email: l.email, name: l.name, reason: "no login here" });
      else if (!loginMayBeGranted(here)) notLinked.push({ email: l.email, name: l.name, reason: "not allowed here" });
      else target.set(l.id, here.id);
    } else if (l.email !== null && l.email === creatorEmail) {
      target.set(l.id, o.creator.loginId); // the creator keeps their own row (and its staff link)
    } else {
      notLinked.push({ email: l.email, name: l.name, reason: "not chosen" });
    }
  }
  await hooks.afterMapping?.();

  const made = await provisionSchedule({ companyId: o.companyId, name: o.name, slug: o.slug, creator: o.creator }, {
    keepGroups: true,
    beforeFlip: async (client) => {
      const db: Db = {
        query: async <T,>(sql: string, ...p: unknown[]) => (await client.query(sql, p)).rows as T[],
        exec: async (sql: string, ...p: unknown[]) => (await client.query(sql, p)).rowCount ?? 0,
      };
      await client.query("BEGIN");
      try {
        const catalog = await readCatalog(db);
        validatePayload(pkg.backup, catalog, await appliedMigrations(db));
        await replaceAll(db, catalog, pkg.backup, secrets, async () => {});
        await hooks.afterReplace?.();
        // The new schedule never backs up with the other server's key: its administrator sets its own.
        await db.exec(`UPDATE "backup_settings" SET "autoEnabled" = false, "publicKey" = NULL, "keyId" = NULL, "keyCreatedAt" = NULL, "verifiedAt" = NULL,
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
    },
    inFlip: async (client, scheduleId) => {
      await hooks.inFlip?.();
      // Links to logins deleted since the matching were already cleared: only links that stand are recorded.
      const rows = (await client.query<{ loginId: string; groupName: string }>(
        `SELECT u."loginId", g."name" AS "groupName" FROM "users" u JOIN "groups" g ON g."id" = u."groupId"
          WHERE u."loginId" IS NOT NULL AND u."loginId" <> $1 ORDER BY u."loginId"`, [o.creator.loginId])).rows;
      for (const r of rows) {
        await client.query(`INSERT INTO yosched_dir."access_log" ("id", "actorLoginId", "scheduleId", "targetLoginId", "action", "groupName") VALUES ($1, $2, $3, $4, 'grant', $5)`,
          [randomUUID(), o.creator.loginId, scheduleId, r.loginId, r.groupName]);
      }
    },
  });
  return { ...made, notLinked };
}
