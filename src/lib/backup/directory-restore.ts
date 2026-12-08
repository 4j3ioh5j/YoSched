// Card #612 S2c: a signed-in server administrator replaces the logins directory from a logins
// backup. Runs in ONE directory transaction, which the caller opens while it holds the exclusive
// write gate of every ready schedule (src/lib/backup/service.ts, restoreDirectory).
//
// The replace is AUTHORITATIVE for the links of every schedule the file covers: each of those
// schedules' rows ends on exactly the login the file gives it (or none). So the safety copy, saved
// first, is an exact undo: restoring it puts every login and link back
// (Codex PLAN r1–r3). A schedule the file doesn't cover (made after it, or a 0.670.0 file) only
// loses links to logins that are gone.

import { DIR_TOUCHED_TABLES, NotServerAdminError, SessionEndedError, type ActorClaims } from "@/lib/directory/dir-write";
import { assertSchemaName } from "@/lib/directory/db-url";
import type { Db, SecretCodec } from "./engine";
import { BackupConflictError } from "./format";
import { buildDirectoryPayload, dirMigrations, readyScheduleSchemas, restoreServerSecurity, restoreCompanyAdmins, validateDirectoryPayload, type DirectoryPayload } from "./directory";
import { blankCredentials } from "./logins-restore";
import { restoreServerPart } from "./server-part";
import { lockCompanyBackupTables, restoreCompanyBackupPart } from "./company-backup-part";
import { restoreOtherServersPart } from "./other-servers-part";
import { restoreCompanyMovesPart } from "./company-moves-part";
import { ensureServerBackupRows } from "./server-rows";
import { lockAddresses, lockDirectoryMeta, restoreDirectoryMeta, type MetaRestoreResult } from "./directory-meta";
import { ROTATE_DIR_EPOCH_SQL, isServerAdminGuardViolation, newEpochValue } from "../directory/logins";

/** skippedCompanyAdmins (card #612 S4): roles in a format-4 file for companies this server doesn't have. */
/** Card #683: plus the names and addresses a format-5 file changed or couldn't apply (MetaRestoreResult). */
export type DirectoryRestoreResult = { logins: number; linksSet: number; unlinked: number; skippedLinks: number; skippedCompanyAdmins: number; safetyFile: string;
  /** Card #613 slice 2: entries of the file's list of other servers left out (this server's own address). */
  otherServersSkipped: number } & MetaRestoreResult;

export const NO_USABLE_ADMIN = "Restoring this logins backup would leave no server administrator who can sign in. Nothing was changed.";
export const CALLER_LOCKED_OUT = "After this restore you could not manage sign-ins yourself, so it wasn't done. Nothing was changed.";

/** Card #612 S3a (PLAN r5): the global lock order. First every ready schedule's tables a
 *  directory transaction touches (id order; DIR_TOUCHED_TABLES in topological order) in EXCLUSIVE
 *  mode: it stops row locks (FOR UPDATE) before any is taken, while plain reads still run. Then
 *  the logins table, ACCESS EXCLUSIVE. The server-admins lock comes last, from the final assert. */
export async function lockForDirectoryReplace(db: Db, schedules: { id: string; schemaName: string }[]): Promise<void> {
  await lockDirectoryMeta(db); // card #683: the directory's schedules and companies come first
  for (const s of [...schedules].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))) {
    const schema = assertSchemaName(s.schemaName);
    const present = new Set((await db.query<{ t: string }>(
      `SELECT t FROM unnest($1::text[]) AS t WHERE to_regclass(format('%I.%I', $2::text, t)) IS NOT NULL`, [...DIR_TOUCHED_TABLES], schema)).map((r) => r.t));
    for (const t of DIR_TOUCHED_TABLES) {
      if (present.has(t)) await db.exec(`LOCK TABLE "${schema}"."${t}" IN EXCLUSIVE MODE`);
    }
  }
  await lockAddresses(db); // card #683
  await db.exec(`LOCK TABLE yosched_dir."logins" IN ACCESS EXCLUSIVE MODE`);
}

export async function replaceDirectory(db: Db, payload: DirectoryPayload, secrets: SecretCodec, opts: {
  /** The schedules whose exclusive write gate the caller holds. */
  gatedIds: Set<string>;
  /** The signed-in server administrator doing this, as their session names them (card #753: rechecked
   *  under the restore's locks, before anything changes). */
  actor: ActorClaims;
  /** Writes the safety copy (the directory as it is now); returns its file name. */
  writeSafety: (current: DirectoryPayload) => Promise<string>;
  meta: { appVersion: string; createdAt: string };
}): Promise<DirectoryRestoreResult> {
  const schedules = await readyScheduleSchemas(db);
  if (schedules.some((s) => !opts.gatedIds.has(s.id))) {
    throw new BackupConflictError("A schedule was added while this restore was starting. Nothing was changed; try again.");
  }
  await lockForDirectoryReplace(db, schedules);
  // Card #753 (Codex PLAN follow-up): the caller's session and role, rechecked under the logins lock
  // (ACCESS EXCLUSIVE: no sign-in, password change or role change lands between this and the commit).
  const me = (await db.query<{ v: number; a: boolean }>(`SELECT "sessionVersion" AS v, "isServerAdmin" AS a FROM yosched_dir."logins" WHERE "id" = $1`, opts.actor.loginId))[0];
  const epoch = (await db.query<{ e: string }>(`SELECT "epoch" AS e FROM yosched_dir."auth_state" WHERE "id" = 'default'`))[0]?.e;
  if (!me || me.v !== opts.actor.sv || !epoch || epoch !== opts.actor.ep) throw new SessionEndedError();
  if (!me.a) throw new NotServerAdminError();
  await ensureServerBackupRows(db); // card #753: the safety copy holds the server's backup settings as they are

  const migrations = await dirMigrations(db);
  validateDirectoryPayload(payload, migrations);
  // Written whole before anything changes (the caller's writer syncs the file and its folder).
  const safetyFile = await opts.writeSafety(await buildDirectoryPayload(db, migrations, secrets, opts.meta));

  // Every session ends: each login's version moves past both the file's and the current value.
  const old = new Map((await db.query<{ id: string; v: number }>(`SELECT "id", "sessionVersion" AS v FROM yosched_dir."logins"`)).map((r) => [r.id, r.v]));
  const rows = payload.tables.logins.map((l) => ({
    ...l,
    totpSecret: typeof l.totpSecret === "string" && l.totpSecret ? secrets.protect(l.totpSecret) : l.totpSecret,
    sessionVersion: Math.max(Number(l.sessionVersion) || 0, old.get(String(l.id)) ?? 0) + 1,
  }));
  await db.exec(`DELETE FROM yosched_dir."logins"`);
  if (rows.length) {
    const cols = Object.keys(rows[0]).map((c) => `"${c.replace(/"/g, "")}"`).join(", ");
    for (let i = 0; i < rows.length; i += 500) {
      await db.exec(`INSERT INTO yosched_dir."logins" (${cols}) SELECT ${cols} FROM json_populate_recordset(NULL::yosched_dir."logins", $1::json)`, JSON.stringify(rows.slice(i, i + 500)));
    }
  }

  const covered = new Set(payload.schedules ?? []);
  let linksSet = 0, unlinked = 0, skippedLinks = 0;
  // A link for a schedule this server doesn't have can't be set anywhere.
  const here = new Set(schedules.map((s) => s.id));
  skippedLinks += (payload.links ?? []).filter((l) => !here.has(l.scheduleId)).length;
  for (const s of schedules) {
    const users = `"${s.schemaName}"."users"`;
    const before = await db.query<{ id: string }>(`SELECT "id" FROM ${users} WHERE "loginId" IS NOT NULL`);
    if (covered.has(s.id)) {
      const mine = (payload.links ?? []).filter((l) => l.scheduleId === s.id).map((l) => ({ u: l.userId, l: l.loginId }));
      await db.exec(`UPDATE ${users} SET "loginId" = NULL WHERE "loginId" IS NOT NULL`);
      const set = mine.length
        ? await db.exec(`UPDATE ${users} u SET "loginId" = f.l FROM json_to_recordset($1::json) AS f(u text, l text) WHERE u."id" = f.u`, JSON.stringify(mine))
        : 0;
      linksSet += set;
      skippedLinks += mine.length - set;
    } else {
      await db.exec(`UPDATE ${users} u SET "loginId" = NULL WHERE u."loginId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM yosched_dir."logins" l WHERE l."id" = u."loginId")`);
    }
    if (before.length) {
      const [{ n }] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${users} WHERE "id" = ANY($1::text[]) AND "loginId" IS NULL`, before.map((r) => r.id));
      unlinked += n;
    }
    await blankCredentials(db, users);
  }
  // Card #612 S3a: a format-3 file also sets the server's security settings.
  await restoreServerSecurity(db, payload);
  // Card #612 S4: a format-4 file also sets the company administrators.
  const { skipped: skippedCompanyAdmins } = await restoreCompanyAdmins(db, payload);
  // Card #753: a format-8 file also sets the server's name and backup settings (this server keeps its id).
  await restoreServerPart(db, payload, { adoptId: false });
  // Card #683: a format-5 file also merges the companies' and schedules' names and addresses.
  const meta = await restoreDirectoryMeta(db, payload);
  // Card #796: a format-9 file also sets each company's backup key and settings (companies here only).
  if (payload.format >= 9) { await lockCompanyBackupTables(db, "EXCLUSIVE"); await restoreCompanyBackupPart(db, payload); }
  // Card #613 slice 2: a format-10 file also replaces the list of other servers (its lock last).
  const { skipped: otherServersSkipped } = await restoreOtherServersPart(db, payload);
  // Card #613 slice 3a: a format-11 file also replaces the companies frozen for a move (its lock after the list's).
  await restoreCompanyMovesPart(db, payload);
  // Every session and trusted device on the server ends, the caller's included.
  await db.exec(ROTATE_DIR_EPOCH_SQL, newEpochValue());

  try {
    await db.exec(`SELECT yosched_dir.assert_usable_server_admin()`); // exec: it returns void, which Prisma cannot read back
  } catch (e) {
    if (isServerAdminGuardViolation(e)) throw new BackupConflictError(NO_USABLE_ADMIN);
    throw e;
  }
  // Card #753 slice B: the caller must still be a server administrator who can sign in; no schedule part.
  const [{ ok }] = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM yosched_dir."logins" WHERE "id" = $1 AND "isServerAdmin" AND "email" IS NOT NULL AND "passwordHash" IS NOT NULL) AS ok`,
    opts.actor.loginId);
  if (!ok) throw new BackupConflictError(CALLER_LOCKED_OUT);

  return { logins: rows.length, linksSet, unlinked, skippedLinks, skippedCompanyAdmins, safetyFile, otherServersSkipped, ...meta };
}
