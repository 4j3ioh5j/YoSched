// Card #612 S2: a schedule restore and the directory logins. The directory is the authority for
// sign-in details; a backup's copy of them (the users table's mirrored columns, or an older
// backup's own credentials) never overwrites a login. It only seeds an EMPTY directory (a fresh
// server rebuilt from a backup). Runs inside the restore transaction, after the rows are written
// and while the users table's own triggers are still paused (src/lib/backup/engine.ts).

import type { Db } from "./engine";
import { BackupFileError } from "./format";
import { isServerAdminGuardViolation } from "../directory/logins";

const CRED = ["email", "passwordHash", "totpSecret", "totpEnabled", "failedAttempts", "lockedUntil", "mustChangePassword", "sessionVersion"] as const;
const cols = (prefix = "") => CRED.map((c) => `${prefix}"${c}"`).join(", ");
export const MIRROR_ON = `SELECT set_config('yosched.mirror', '1', true)`;
export const MIRROR_OFF = `SELECT set_config('yosched.mirror', '', true)`;

/** The logins this schedule's users rows name right now (read before the restore replaces them). */
export async function linkedLogins(db: Db): Promise<string[]> {
  const rows = await db.query<{ id: string }>(`SELECT "loginId" AS id FROM "users" WHERE "loginId" IS NOT NULL`);
  return rows.map((r) => r.id);
}

/** The users table's credential columns, rebuilt from the directory. `mirrored`: the first
 *  schedule's table, which mirrors its rows' logins for one release; any other holds none. Run with
 *  the mirror flag set. Every email is cleared first: the column is unique and checked row by
 *  row, so two rows that swapped logins would collide half way (Codex, card #612 S2c). */
export async function rebuildCredentialMirror(db: Db, table: string, mirrored: boolean): Promise<void> {
  if (mirrored) {
    await db.exec(`UPDATE ${table} SET "email" = NULL WHERE "email" IS NOT NULL`);
    await db.exec(`UPDATE ${table} u SET (${cols()}) = (SELECT ${cols("l.")} FROM yosched_dir."logins" l WHERE l."id" = u."loginId") WHERE u."loginId" IS NOT NULL`);
  }
  await db.exec(
    `UPDATE ${table} SET "email" = NULL, "passwordHash" = NULL, "totpSecret" = NULL, "totpEnabled" = false, "failedAttempts" = 0,
            "lockedUntil" = NULL, "mustChangePassword" = false
      WHERE ${mirrored ? `"loginId" IS NULL AND` : ""} ("email" IS NOT NULL OR "passwordHash" IS NOT NULL OR "totpSecret" IS NOT NULL)`);
}

/** After the restored rows are written, before the triggers come back:
 *  1. an empty directory is seeded from the restored rows (fresh-server recovery);
 *  2. a row from an older backup (no loginId) is linked to the login of its own id;
 *  3. a link to a login that no longer exists is dropped (the row becomes a shell);
 *  4. every login named before or after the restore ends its sessions (session version + 1),
 *     so a restored grant never revives an old session's view of this schedule;
 *  5. the rows' credential columns are rebuilt from the directory (the first schedule's mirror
 *     for one release; any other schedule's rows hold none);
 *  6. a server administrator who can sign in must remain (the users table's own deferred check
 *     is paused with its other triggers, so it is asked here). A first-run restore must END with
 *     one: a schedule backup holds no sign-in details, so the logins backup comes first. */
export async function reconcileLogins(db: Db, before: string[], opts: { initial?: boolean } = {}): Promise<void> {
  await db.query(MIRROR_ON);
  const [{ n }] = await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM yosched_dir."logins"`);
  if (n === 0) {
    await db.exec(
      `INSERT INTO yosched_dir."logins" ("id", "name", ${cols()}, "isServerAdmin", "createdAt", "updatedAt")
       SELECT coalesce(u."loginId", u."id"), u."name", ${cols("u.")},
              (u."isActive" AND g."permissions" @> ARRAY['users:edit']), u."createdAt", now()
         FROM "users" u JOIN "groups" g ON g."id" = u."groupId"
        WHERE u."email" IS NOT NULL OR u."passwordHash" IS NOT NULL
       ON CONFLICT DO NOTHING`);
  }
  await db.exec(
    `UPDATE "users" u SET "loginId" = u."id"
      WHERE u."loginId" IS NULL AND (u."email" IS NOT NULL OR u."passwordHash" IS NOT NULL)
        AND EXISTS (SELECT 1 FROM yosched_dir."logins" l WHERE l."id" = u."id")
        AND NOT EXISTS (SELECT 1 FROM "users" o WHERE o."loginId" = u."id")`);
  await db.exec(`UPDATE "users" u SET "loginId" = NULL WHERE u."loginId" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM yosched_dir."logins" l WHERE l."id" = u."loginId")`);

  const after = (await linkedLogins(db));
  const all = [...new Set([...before, ...after])];
  if (all.length) await db.exec(`UPDATE yosched_dir."logins" SET "sessionVersion" = "sessionVersion" + 1, "updatedAt" = now() WHERE "id" = ANY($1::text[])`, all);

  const [{ s }] = await db.query<{ s: string }>(`SELECT current_schema() AS s`);
  await rebuildCredentialMirror(db, `"users"`, s === "public");
  await db.query(MIRROR_OFF);

  // Strict, as on every other path; skipped only on a server that has no server administrator at
  // all (nothing this restore could take away; a first-run restore is checked just below).
  try {
    await db.query(`SELECT yosched_dir.assert_usable_server_admin() WHERE EXISTS (SELECT 1 FROM yosched_dir."logins" WHERE "isServerAdmin")`);
  } catch (e) {
    if (isServerAdminGuardViolation(e)) throw new BackupFileError("Restoring this backup would leave no server administrator who can sign in. Nothing was changed.");
    throw e;
  }
  if (opts.initial) {
    const [{ ok }] = await db.query<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM "users" u JOIN yosched_dir."logins" l ON l."id" = u."loginId" JOIN "groups" g ON g."id" = u."groupId"
        WHERE u."isActive" AND l."isServerAdmin" AND g."permissions" @> ARRAY['users:edit']) AS ok`);
    if (!ok) throw new BackupFileError("Nobody could sign in after restoring this backup: it holds no sign-in details. Restore the logins backup first, then this one.");
  }
}
