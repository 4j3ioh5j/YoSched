-- Card #753 slice B: the card-612 copies between this schedule and the directory end. The directory
-- migration 20261212000000_retire_mirrors_753 (it runs first) already dropped these triggers in every
-- schedule that existed then; this drops them, with their functions, here and in every schedule made
-- later from this list. Then the users table's sign-in columns are blanked, as every schedule but the
-- first already had them: sign-in details live only in the directory's logins. The columns stay (a
-- later release drops them); sessionVersion is left as it is. Re-runnable.

BEGIN;

LOCK TABLE "scheduling_preferences" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE "users" IN ACCESS EXCLUSIVE MODE;

DROP TRIGGER IF EXISTS "prefs_mirror_to_server_settings" ON "scheduling_preferences";
DROP FUNCTION IF EXISTS mirror_prefs_to_server_settings();
DROP TRIGGER IF EXISTS "prefs_fill_from_server_settings" ON "scheduling_preferences";
DROP FUNCTION IF EXISTS fill_prefs_from_server_settings();
DROP TRIGGER IF EXISTS "users_mirror_to_login" ON "users";
DROP FUNCTION IF EXISTS mirror_users_to_login();

UPDATE "users"
   SET "email" = NULL, "passwordHash" = NULL, "totpSecret" = NULL, "totpEnabled" = false, "failedAttempts" = 0,
       "lockedUntil" = NULL, "mustChangePassword" = false
 WHERE "email" IS NOT NULL OR "passwordHash" IS NOT NULL OR "totpSecret" IS NOT NULL OR "totpEnabled"
    OR "failedAttempts" <> 0 OR "lockedUntil" IS NOT NULL OR "mustChangePassword";

COMMIT;
