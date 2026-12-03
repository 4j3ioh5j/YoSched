-- Card #612 S2: logins move into the directory (yosched_dir, migrated first by deploy.sh).
-- A users row now gives access to the login named by "loginId"; a row without one is a shell.
-- Written to be safe to run again (the database tests apply it on top of a schema built from
-- schema.prisma, which already has the column).

ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "loginId" TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS "users_loginId_key" ON "users"("loginId");

-- The first schedule's credentials, sign-in history and auth epoch are copied into the
-- directory. Every row with an email or a password is a login, under the row's own id.
DO $$
BEGIN
  IF current_schema() = 'public' AND to_regclass('yosched_dir.logins') IS NOT NULL THEN
    INSERT INTO yosched_dir.logins ("id", "email", "name", "passwordHash", "totpSecret", "totpEnabled", "failedAttempts",
                                    "lockedUntil", "mustChangePassword", "sessionVersion", "isServerAdmin", "createdAt", "updatedAt")
    SELECT u."id", u."email", u."name", u."passwordHash", u."totpSecret", u."totpEnabled", u."failedAttempts",
           u."lockedUntil", u."mustChangePassword", u."sessionVersion",
           -- Owner decision #87: whoever can manage users today keeps managing sign-in details.
           (u."isActive" AND g."permissions" @> ARRAY['users:edit']), u."createdAt", now()
      FROM "users" u JOIN "groups" g ON g."id" = u."groupId"
     WHERE u."loginId" IS NULL AND (u."email" IS NOT NULL OR u."passwordHash" IS NOT NULL)
    ON CONFLICT ("id") DO NOTHING;

    UPDATE "users" u SET "loginId" = u."id"
     WHERE u."loginId" IS NULL AND (u."email" IS NOT NULL OR u."passwordHash" IS NOT NULL)
       AND EXISTS (SELECT 1 FROM yosched_dir.logins l WHERE l."id" = u."id");

    INSERT INTO yosched_dir.auth_state ("id", "epoch", "updatedAt")
    SELECT "id", "epoch", now() FROM "auth_state" WHERE "id" = 'default'
    ON CONFLICT ("id") DO NOTHING;

    INSERT INTO yosched_dir.login_logs ("id", "email", "loginId", "success", "reason", "ipAddress", "userAgent", "createdAt")
    SELECT "id", "email", "userId", "success", "reason", "ipAddress", "userAgent", "createdAt" FROM "login_logs"
    ON CONFLICT ("id") DO NOTHING;
  END IF;
END
$$;

-- The mirror, the first schedule's users → the directory, for one release: the previous build
-- reads and writes credentials in this table. Its writes reach the directory; the directory's
-- own writes come back through yosched_dir.mirror_login_to_users (the flag stops the echo).
-- New code never writes these columns of users (a source test checks it).
CREATE OR REPLACE FUNCTION mirror_users_to_login() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  l RECORD;
BEGIN
  IF TG_TABLE_SCHEMA <> 'public' THEN
    RETURN NEW;
  END IF;
  IF coalesce(current_setting('yosched.mirror', true), '') = '1' THEN
    RETURN NEW;
  END IF;
  IF to_regclass('yosched_dir.logins') IS NULL THEN
    RETURN NEW;
  END IF;

  -- Linked to a login (new row, or a changed link): the row shows that login's credentials.
  IF NEW."loginId" IS NOT NULL AND (TG_OP = 'INSERT' OR NEW."loginId" IS DISTINCT FROM OLD."loginId") THEN
    SELECT * INTO l FROM yosched_dir.logins WHERE "id" = NEW."loginId";
    IF NOT FOUND THEN
      RAISE EXCEPTION 'users row % names login %, which does not exist', NEW."id", NEW."loginId";
    END IF;
    NEW."email" := l."email"; NEW."passwordHash" := l."passwordHash"; NEW."totpSecret" := l."totpSecret";
    NEW."totpEnabled" := l."totpEnabled"; NEW."failedAttempts" := l."failedAttempts"; NEW."lockedUntil" := l."lockedUntil";
    NEW."mustChangePassword" := l."mustChangePassword"; NEW."sessionVersion" := l."sessionVersion";
    RETURN NEW;
  END IF;

  -- Unlinked: the row no longer signs in.
  IF TG_OP = 'UPDATE' AND NEW."loginId" IS NULL AND OLD."loginId" IS NOT NULL THEN
    NEW."email" := NULL; NEW."passwordHash" := NULL; NEW."totpSecret" := NULL; NEW."totpEnabled" := false;
    NEW."failedAttempts" := 0; NEW."lockedUntil" := NULL; NEW."mustChangePassword" := false;
    RETURN NEW;
  END IF;

  -- No login yet, but the previous build gave the row an email or a password: it is a login.
  IF NEW."loginId" IS NULL THEN
    IF NEW."email" IS NOT NULL OR NEW."passwordHash" IS NOT NULL THEN
      PERFORM set_config('yosched.mirror', '1', true);
      INSERT INTO yosched_dir.logins ("id", "email", "name", "passwordHash", "totpSecret", "totpEnabled", "failedAttempts",
                                      "lockedUntil", "mustChangePassword", "sessionVersion", "updatedAt")
      VALUES (NEW."id", NEW."email", NEW."name", NEW."passwordHash", NEW."totpSecret", NEW."totpEnabled", NEW."failedAttempts",
              NEW."lockedUntil", NEW."mustChangePassword", NEW."sessionVersion", now())
      ON CONFLICT ("id") DO UPDATE SET "email" = EXCLUDED."email", "passwordHash" = EXCLUDED."passwordHash",
              "totpSecret" = EXCLUDED."totpSecret", "totpEnabled" = EXCLUDED."totpEnabled", "failedAttempts" = EXCLUDED."failedAttempts",
              "lockedUntil" = EXCLUDED."lockedUntil", "mustChangePassword" = EXCLUDED."mustChangePassword",
              "sessionVersion" = EXCLUDED."sessionVersion", "updatedAt" = now();
      PERFORM set_config('yosched.mirror', '', true);
      NEW."loginId" := NEW."id";
    END IF;
    RETURN NEW;
  END IF;

  -- Same login, credentials that differ from the login's: written by the previous build, the
  -- directory takes them. Compared with the LOGIN, not with OLD: the previous build's restore
  -- writes the rows with the triggers paused and then re-runs them (UPDATE id = id, OLD = NEW),
  -- and the directory must still end up with what the restored rows carry. New code never
  -- writes these columns, and the directory's own writes keep them equal (the flag above).
  SELECT * INTO l FROM yosched_dir.logins WHERE "id" = NEW."loginId";
  IF FOUND AND (NEW."email", NEW."passwordHash", NEW."totpSecret", NEW."totpEnabled", NEW."failedAttempts", NEW."lockedUntil", NEW."mustChangePassword", NEW."sessionVersion")
     IS DISTINCT FROM
     (l."email", l."passwordHash", l."totpSecret", l."totpEnabled", l."failedAttempts", l."lockedUntil", l."mustChangePassword", l."sessionVersion") THEN
    PERFORM set_config('yosched.mirror', '1', true);
    UPDATE yosched_dir.logins SET "email" = NEW."email", "passwordHash" = NEW."passwordHash", "totpSecret" = NEW."totpSecret",
           "totpEnabled" = NEW."totpEnabled", "failedAttempts" = NEW."failedAttempts", "lockedUntil" = NEW."lockedUntil",
           "mustChangePassword" = NEW."mustChangePassword", "sessionVersion" = NEW."sessionVersion", "updatedAt" = now()
     WHERE "id" = NEW."loginId";
    PERFORM set_config('yosched.mirror', '', true);
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "users_mirror_to_login" ON "users";
CREATE TRIGGER "users_mirror_to_login"
BEFORE INSERT OR UPDATE ON "users"
FOR EACH ROW EXECUTE FUNCTION mirror_users_to_login();

-- A server administrator who can still sign in always remains: deactivating, detaching, moving
-- to another group or deleting a row that gives a server administrator's login access, and
-- taking users:edit away from a group, are checked at commit
-- (yosched_dir.server_admin_row_check, in the directory migration 20261204000000_logins_612).
-- On every schedule's users table.
DROP TRIGGER IF EXISTS "users_server_admin_check" ON "users";
CREATE CONSTRAINT TRIGGER "users_server_admin_check"
AFTER UPDATE ON "users" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD."isActive" AND OLD."loginId" IS NOT NULL
                   AND (NOT NEW."isActive" OR NEW."loginId" IS DISTINCT FROM OLD."loginId"
                        OR NEW."groupId" IS DISTINCT FROM OLD."groupId"))
EXECUTE FUNCTION yosched_dir.server_admin_row_check();

DROP TRIGGER IF EXISTS "users_server_admin_delete_check" ON "users";
CREATE CONSTRAINT TRIGGER "users_server_admin_delete_check"
AFTER DELETE ON "users" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD."isActive" AND OLD."loginId" IS NOT NULL)
EXECUTE FUNCTION yosched_dir.server_admin_row_check();

DROP TRIGGER IF EXISTS "groups_server_admin_check" ON "groups";
CREATE CONSTRAINT TRIGGER "groups_server_admin_check"
AFTER UPDATE ON "groups" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD."permissions" @> ARRAY['users:edit'] AND NOT NEW."permissions" @> ARRAY['users:edit'])
EXECUTE FUNCTION yosched_dir.server_admin_group_check();
