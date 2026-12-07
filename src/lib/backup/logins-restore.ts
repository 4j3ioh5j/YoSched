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

/** The logins this schedule's users rows name right now (read before the restore replaces them). */
export async function linkedLogins(db: Db): Promise<string[]> {
  const rows = await db.query<{ id: string }>(`SELECT "loginId" AS id FROM "users" WHERE "loginId" IS NOT NULL`);
  return rows.map((r) => r.id);
}

/** Card #753 slice B: a users table holds no sign-in details (they live only in the directory's logins;
 *  the first schedule's copy ended with the schedule migration 20261227000000_retire_mirrors_753). A
 *  restored file's copy of them is cleared. sessionVersion is left as it is. */
export async function blankCredentials(db: Db, table: string): Promise<void> {
  await db.exec(
    `UPDATE ${table} SET "email" = NULL, "passwordHash" = NULL, "totpSecret" = NULL, "totpEnabled" = false, "failedAttempts" = 0,
            "lockedUntil" = NULL, "mustChangePassword" = false
      WHERE "email" IS NOT NULL OR "passwordHash" IS NOT NULL OR "totpSecret" IS NOT NULL OR "totpEnabled"
         OR "failedAttempts" <> 0 OR "lockedUntil" IS NOT NULL OR "mustChangePassword"`);
}

/** After the restored rows are written, before the triggers come back:
 *  1. an empty directory is seeded from the restored rows (fresh-server recovery);
 *  2. a row from an older backup (no loginId) is linked to the login of its own id;
 *  3. a link to a login that no longer exists is dropped (the row becomes a shell);
 *  4. every login named before or after the restore ends its sessions (session version + 1),
 *     so a restored grant never revives an old session's view of this schedule;
 *  5. the rows' credential columns are cleared (card #753 slice B: no schedule holds them);
 *  6. a server administrator who can sign in must remain. A first-run restore must END with one:
 *     a schedule backup holds no sign-in details, so the logins backup comes first. Card #753 slice B:
 *     usable = a server administrator login with an email and a password; no schedule access needed. */
export async function reconcileLogins(db: Db, before: string[], opts: { initial?: boolean } = {}): Promise<void> {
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

  await blankCredentials(db, `"users"`);

  // Strict, as on every other path; skipped only on a server that has no server administrator at
  // all (nothing this restore could take away; a first-run restore is checked just below).
  try {
    await db.exec(`SELECT yosched_dir.assert_usable_server_admin() WHERE EXISTS (SELECT 1 FROM yosched_dir."logins" WHERE "isServerAdmin")`);
  } catch (e) {
    if (isServerAdminGuardViolation(e)) throw new BackupFileError("Restoring this backup would leave no server administrator who can sign in. Nothing was changed.");
    throw e;
  }
  if (opts.initial) {
    const [{ ok }] = await db.query<{ ok: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM yosched_dir."logins" WHERE "isServerAdmin" AND "email" IS NOT NULL AND "passwordHash" IS NOT NULL) AS ok`);
    if (!ok) throw new BackupFileError("Nobody could sign in after restoring this backup: it holds no sign-in details. Restore the logins backup first, then this one.");
  }
}
