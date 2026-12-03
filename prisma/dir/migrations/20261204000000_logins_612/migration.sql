-- Card #612 S2: logins move into the directory. The data is copied by the schedule migration
-- 20261225000000_logins_612 (it runs after this one, and only it knows the users table).

CREATE TABLE "logins" (
    "id" TEXT NOT NULL,
    "email" TEXT,
    "name" TEXT NOT NULL,
    "passwordHash" TEXT,
    "totpSecret" TEXT,
    "totpEnabled" BOOLEAN NOT NULL DEFAULT false,
    "failedAttempts" INTEGER NOT NULL DEFAULT 0,
    "lockedUntil" TIMESTAMP(3),
    "mustChangePassword" BOOLEAN NOT NULL DEFAULT false,
    "sessionVersion" INTEGER NOT NULL DEFAULT 0,
    "isServerAdmin" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "logins_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "logins_email_key" ON "logins"("email");

CREATE TABLE "auth_state" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "epoch" TEXT NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "auth_state_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "login_logs" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "loginId" TEXT,
    "success" BOOLEAN NOT NULL,
    "reason" TEXT,
    "ipAddress" TEXT,
    "userAgent" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "login_logs_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "login_logs_email_idx" ON "login_logs"("email");
CREATE INDEX "login_logs_createdAt_idx" ON "login_logs"("createdAt");

-- The mirror, directory → the first schedule's users table, for one release: a rollback to the
-- previous build (which reads credentials from public.users) then accepts exactly the current
-- passwords. The flag yosched.mirror is set only around the mirror's own write, so the reverse
-- trigger on public.users does not echo it back, and later writes in the same transaction are
-- still mirrored.
CREATE OR REPLACE FUNCTION yosched_dir.mirror_login_to_users() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('yosched.mirror', true), '') = '1' THEN
    RETURN NULL;
  END IF;
  IF to_regclass('public.users') IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('yosched.mirror', '1', true);
  IF TG_OP = 'DELETE' THEN
    UPDATE public.users SET "loginId" = NULL, "email" = NULL, "passwordHash" = NULL, "totpSecret" = NULL,
           "totpEnabled" = false, "failedAttempts" = 0, "lockedUntil" = NULL, "mustChangePassword" = false
     WHERE "loginId" = OLD."id";
  ELSE
    UPDATE public.users SET "email" = NEW."email", "passwordHash" = NEW."passwordHash", "totpSecret" = NEW."totpSecret",
           "totpEnabled" = NEW."totpEnabled", "failedAttempts" = NEW."failedAttempts", "lockedUntil" = NEW."lockedUntil",
           "mustChangePassword" = NEW."mustChangePassword", "sessionVersion" = NEW."sessionVersion"
     WHERE "loginId" = NEW."id"
       AND ("email", "passwordHash", "totpSecret", "totpEnabled", "failedAttempts", "lockedUntil", "mustChangePassword", "sessionVersion")
           IS DISTINCT FROM
           (NEW."email", NEW."passwordHash", NEW."totpSecret", NEW."totpEnabled", NEW."failedAttempts", NEW."lockedUntil", NEW."mustChangePassword", NEW."sessionVersion");
  END IF;
  PERFORM set_config('yosched.mirror', '', true);
  RETURN NULL;
END;
$$;

CREATE TRIGGER "logins_mirror_to_users"
AFTER INSERT OR UPDATE OR DELETE ON "logins"
FOR EACH ROW EXECUTE FUNCTION yosched_dir.mirror_login_to_users();

-- A server administrator who can still sign in always remains (owner decision #87; Codex r1 on
-- card #612 S2a). Usable = a login with isServerAdmin whose row in some ready schedule is active,
-- linked to it, and in a group that can manage users (the Users page, where sign-in details are
-- managed, asks for users:edit; Codex r2). Every change that can remove either part from a server administrator (revoke,
-- delete a login; deactivate, detach, delete the row of a server administrator's login) runs this
-- check at commit, through the deferred constraint triggers below and on each schedule's users
-- table (the schedule migration 20261225000000_logins_612). A restore pauses those triggers and
-- calls it itself. The check is strict: removing the last one also leaves nobody linked, and that
-- is refused too (Codex PLAN r2). A new server gets its first one by inserts, which are not
-- watched; changes to anyone who is not a server administrator never run it.
-- The lock is the one advisoryXactLock(tx, "server-admins") takes in a directory transaction
-- (src/lib/advisory-lock.ts): concurrent removals queue here, and each check reads with a fresh
-- snapshot taken after the lock (read committed), so it sees the one before it.
CREATE OR REPLACE FUNCTION yosched_dir.assert_usable_server_admin() RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
  parts TEXT;
  usable BOOLEAN;
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('yosched_dir:server-admins:', 0));
  SELECT string_agg(format('SELECT u."loginId" FROM %I."users" u JOIN %I."groups" g ON g."id" = u."groupId" WHERE u."isActive" AND u."loginId" IS NOT NULL AND g."permissions" @> ARRAY[''users:edit'']', s."schemaName", s."schemaName"), ' UNION ALL ')
    INTO parts
    FROM yosched_dir."schedules" s
   WHERE s."status" = 'ready' AND to_regclass(format('%I."users"', s."schemaName")) IS NOT NULL;
  IF parts IS NOT NULL THEN
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM (%s) r JOIN yosched_dir."logins" l ON l."id" = r."loginId" WHERE l."isServerAdmin")', parts)
      INTO usable;
  END IF;
  IF NOT coalesce(usable, false) THEN
    RAISE EXCEPTION 'no server administrator could sign in after this change' USING ERRCODE = 'P0612';
  END IF;
END;
$$;

CREATE OR REPLACE FUNCTION yosched_dir.server_admin_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  PERFORM yosched_dir.assert_usable_server_admin();
  RETURN NULL;
END;
$$;

-- A schedule's users row: checked only when its login is a server administrator. A login revoked
-- or deleted in the same transaction is checked by the triggers on logins.
CREATE OR REPLACE FUNCTION yosched_dir.server_admin_row_check() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM yosched_dir."logins" WHERE "id" = OLD."loginId" AND "isServerAdmin") THEN
    PERFORM yosched_dir.assert_usable_server_admin();
  END IF;
  RETURN NULL;
END;
$$;

-- A schedule's group that loses users:edit: checked only when a server administrator's active
-- row is in it.
CREATE OR REPLACE FUNCTION yosched_dir.server_admin_group_check() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  hit BOOLEAN;
BEGIN
  EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I."users" u JOIN yosched_dir."logins" l ON l."id" = u."loginId" WHERE u."groupId" = $1 AND u."isActive" AND l."isServerAdmin")', TG_TABLE_SCHEMA)
    INTO hit USING OLD."id";
  IF hit THEN
    PERFORM yosched_dir.assert_usable_server_admin();
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "logins_server_admin_revoke_check"
AFTER UPDATE ON "logins" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD."isServerAdmin" AND NOT NEW."isServerAdmin")
EXECUTE FUNCTION yosched_dir.server_admin_check();

CREATE CONSTRAINT TRIGGER "logins_server_admin_delete_check"
AFTER DELETE ON "logins" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW WHEN (OLD."isServerAdmin")
EXECUTE FUNCTION yosched_dir.server_admin_check();
