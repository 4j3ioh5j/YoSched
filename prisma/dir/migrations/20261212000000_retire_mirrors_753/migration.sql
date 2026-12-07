-- Card #753 slice B: the card-612 copies between the directory and the first schedule end, and a
-- server administrator no longer needs access to any schedule.
--
-- 1. The copies stop, BOTH directions in this one transaction (Codex #4975): deploy.sh runs the
--    directory migrations first, while the previous build still runs, and the schedule migration
--    20261227000000_retire_mirrors_753 only later. If only the directory -> schedule copy stopped
--    here, an ordinary edit of a first-schedule users row in between would copy that row's stale
--    password, two-factor and session version back into the login. So this migration also drops
--    the schedule -> directory triggers in every schedule schema that has them (the schedule
--    migration drops them again, IF EXISTS, with their functions, and covers schedules made later).
--      A  yosched_dir.logins          logins_mirror_to_users            (directory -> users)
--      D  yosched_dir.server_settings server_settings_mirror            (directory -> prefs)
--      B  <schema>.users              users_mirror_to_login             (users -> directory)
--      F  <schema>.scheduling_preferences prefs_mirror_to_server_settings (prefs -> directory)
--      G  <schema>.scheduling_preferences prefs_fill_from_server_settings (directory -> new prefs row)
-- 2. A usable server administrator = a login with isServerAdmin, an email and a password. A schedule's
--    users rows and groups no longer count, so their checks become no-ops.
--
-- Lock order (Codex #4978): the one dirWrite uses (src/lib/directory/dir-write.ts): the schedules list
-- (SHARE), then each schedule's groups, scheduling_preferences, users in schedule id order, then logins,
-- then server_settings. Re-runnable: every drop is IF EXISTS, every function CREATE OR REPLACE.

BEGIN;

LOCK TABLE yosched_dir."schedules" IN SHARE MODE;

DO $$
DECLARE
  s TEXT;
  t TEXT;
  schemas TEXT[];
BEGIN
  SELECT coalesce(array_agg(x."schemaName" ORDER BY x."id"), ARRAY[]::text[]) INTO schemas
    FROM yosched_dir."schedules" x
   WHERE x."schemaName" ~ '^[a-z_][a-z0-9_]{0,62}$' AND x."schemaName" <> 'yosched_dir';
  IF NOT 'public' = ANY (schemas) THEN
    schemas := ARRAY['public'] || schemas;
  END IF;
  -- Every table first, in order; the drops after.
  FOREACH s IN ARRAY schemas LOOP
    FOREACH t IN ARRAY ARRAY['groups', 'scheduling_preferences', 'users'] LOOP
      IF to_regclass(format('%I.%I', s, t)) IS NOT NULL THEN
        EXECUTE format('LOCK TABLE %I.%I IN ACCESS EXCLUSIVE MODE', s, t);
      END IF;
    END LOOP;
  END LOOP;
  FOREACH s IN ARRAY schemas LOOP
    IF to_regclass(format('%I.%I', s, 'scheduling_preferences')) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS "prefs_mirror_to_server_settings" ON %I."scheduling_preferences"', s);
      EXECUTE format('DROP TRIGGER IF EXISTS "prefs_fill_from_server_settings" ON %I."scheduling_preferences"', s);
    END IF;
    IF to_regclass(format('%I.%I', s, 'users')) IS NOT NULL THEN
      EXECUTE format('DROP TRIGGER IF EXISTS "users_mirror_to_login" ON %I."users"', s);
    END IF;
  END LOOP;
END
$$;

LOCK TABLE yosched_dir."logins" IN ACCESS EXCLUSIVE MODE;
LOCK TABLE yosched_dir."server_settings" IN ACCESS EXCLUSIVE MODE;

DROP TRIGGER IF EXISTS "logins_mirror_to_users" ON yosched_dir."logins";
DROP FUNCTION IF EXISTS yosched_dir.mirror_login_to_users();
DROP TRIGGER IF EXISTS "server_settings_mirror" ON yosched_dir."server_settings";
DROP FUNCTION IF EXISTS yosched_dir.mirror_server_settings();

-- Same name, lock and error (SQLSTATE P0612) as before; only what counts as usable changes.
CREATE OR REPLACE FUNCTION yosched_dir.assert_usable_server_admin() RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('yosched_dir:server-admins:', 0));
  IF NOT EXISTS (SELECT 1 FROM yosched_dir."logins"
                  WHERE "isServerAdmin" AND "email" IS NOT NULL AND "passwordHash" IS NOT NULL) THEN
    RAISE EXCEPTION 'no server administrator could sign in after this change' USING ERRCODE = 'P0612';
  END IF;
END;
$$;

-- A schedule's users rows and groups no longer decide it. The constraint triggers that call these stay
-- on each schedule's tables (made by a schedule migration) and now do nothing.
CREATE OR REPLACE FUNCTION yosched_dir.server_admin_row_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION yosched_dir.server_admin_group_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RETURN NULL;
END;
$$;

-- Checked only when a usable server administrator stops being one (revoked, or their email or
-- password cleared) or is deleted; then strictly.
DROP TRIGGER IF EXISTS "logins_server_admin_revoke_check" ON yosched_dir."logins";
CREATE CONSTRAINT TRIGGER "logins_server_admin_revoke_check"
AFTER UPDATE ON yosched_dir."logins" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD."isServerAdmin" AND OLD."email" IS NOT NULL AND OLD."passwordHash" IS NOT NULL
                   AND NOT (NEW."isServerAdmin" AND NEW."email" IS NOT NULL AND NEW."passwordHash" IS NOT NULL))
EXECUTE FUNCTION yosched_dir.server_admin_check();

DROP TRIGGER IF EXISTS "logins_server_admin_delete_check" ON yosched_dir."logins";
CREATE CONSTRAINT TRIGGER "logins_server_admin_delete_check"
AFTER DELETE ON yosched_dir."logins" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD."isServerAdmin" AND OLD."email" IS NOT NULL AND OLD."passwordHash" IS NOT NULL)
EXECUTE FUNCTION yosched_dir.server_admin_check();

COMMIT;
