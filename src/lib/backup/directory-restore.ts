// Card #612 S2c: a signed-in server administrator replaces the logins directory from a logins
// backup. Runs in ONE directory transaction, which the caller opens while it holds the exclusive
// write gate of every ready schedule (src/lib/backup/service.ts, restoreDirectory).
//
// The replace is AUTHORITATIVE for the links of every schedule the file covers: each of those
// schedules' rows ends on exactly the login the file gives it (or none). So the safety copy, saved
// first, is an exact undo: restoring it puts every login, link and mirrored credential back
// (Codex PLAN r1–r3). A schedule the file doesn't cover (made after it, or a 0.670.0 file) only
// loses links to logins that are gone.

import type { Db, SecretCodec } from "./engine";
import { BackupConflictError } from "./format";
import { buildDirectoryPayload, dirMigrations, readyScheduleSchemas, validateDirectoryPayload, type DirectoryPayload } from "./directory";
import { MIRROR_OFF, MIRROR_ON, rebuildCredentialMirror } from "./logins-restore";
import { ROTATE_DIR_EPOCH_SQL, isServerAdminGuardViolation, newEpochValue } from "../directory/logins";

export type DirectoryRestoreResult = { logins: number; linksSet: number; unlinked: number; skippedLinks: number; safetyFile: string };

export const NO_USABLE_ADMIN = "Restoring this logins backup would leave no server administrator who can sign in. Nothing was changed.";
export const CALLER_LOCKED_OUT = "After this restore you could not manage sign-ins yourself, so it wasn't done. Nothing was changed.";

export async function replaceDirectory(db: Db, payload: DirectoryPayload, secrets: SecretCodec, opts: {
  /** The schedules whose exclusive write gate the caller holds. */
  gatedIds: Set<string>;
  /** The signed-in server administrator doing this. */
  callerLoginId: string;
  /** Writes the safety copy (the directory as it is now); returns its file name. */
  writeSafety: (current: DirectoryPayload) => Promise<string>;
  meta: { appVersion: string; createdAt: string };
}): Promise<DirectoryRestoreResult> {
  await db.exec(`LOCK TABLE yosched_dir."logins" IN ACCESS EXCLUSIVE MODE`);
  const schedules = await readyScheduleSchemas(db);
  if (schedules.some((s) => !opts.gatedIds.has(s.id))) {
    throw new BackupConflictError("A schedule was added while this restore was starting. Nothing was changed; try again.");
  }
  for (const s of schedules) await db.exec(`LOCK TABLE "${s.schemaName}"."users" IN SHARE ROW EXCLUSIVE MODE`);

  const migrations = await dirMigrations(db);
  validateDirectoryPayload(payload, migrations);
  // Written whole before anything changes (the caller's writer syncs the file and its folder).
  const safetyFile = await opts.writeSafety(await buildDirectoryPayload(db, migrations, secrets, opts.meta));

  await db.query(MIRROR_ON);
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
    await rebuildCredentialMirror(db, users, s.schemaName === "public");
  }
  await db.query(MIRROR_OFF);
  // Every session and trusted device on the server ends, the caller's included.
  await db.exec(ROTATE_DIR_EPOCH_SQL, newEpochValue());

  try {
    await db.query(`SELECT yosched_dir.assert_usable_server_admin()`);
  } catch (e) {
    if (isServerAdminGuardViolation(e)) throw new BackupConflictError(NO_USABLE_ADMIN);
    throw e;
  }
  const parts = schedules.map((s) => `SELECT 1 FROM "${s.schemaName}"."users" u JOIN "${s.schemaName}"."groups" g ON g."id" = u."groupId"
    WHERE u."loginId" = $1 AND u."isActive" AND g."permissions" @> ARRAY['users:edit']`);
  const [{ ok }] = await db.query<{ ok: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM yosched_dir."logins" WHERE "id" = $1 AND "isServerAdmin") AND ${parts.length ? `EXISTS (${parts.join(" UNION ALL ")})` : "false"} AS ok`,
    opts.callerLoginId);
  if (!ok) throw new BackupConflictError(CALLER_LOCKED_OUT);

  return { logins: rows.length, linksSet, unlinked, skippedLinks, safetyFile };
}
