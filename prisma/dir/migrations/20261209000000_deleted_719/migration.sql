-- Card #719 slice 2a: a schedule or a company can be deleted (hidden, kept whole) and restored by a
-- server administrator. Additive: status is untouched (a deleted schedule stays 'ready' underneath, so
-- the deploy's migrations, directory writes, backups and first-run counts see it as before), and an
-- older build simply never reads the new columns (it shows deleted ones again after a code rollback).
--   schedules."deletedAt"           set while the schedule is deleted;
--   schedules."deletedWithCompany"  it was deleted by its company's delete (its company's restore brings it back);
--   companies."deletedAt"           set while the company is deleted.

ALTER TABLE "schedules" ADD COLUMN "deletedAt" TIMESTAMPTZ(3);
ALTER TABLE "schedules" ADD COLUMN "deletedWithCompany" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "companies" ADD COLUMN "deletedAt" TIMESTAMPTZ(3);

-- The first schedule (schema public) holds the server's sign-in and backup settings, and first-run
-- recovery restores into it: it and its company can never be deleted, by any writer (a restore, an
-- older build, a raw statement). SQLSTATE P0719.
CREATE OR REPLACE FUNCTION yosched_dir.keep_first_schedule() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_NAME = 'schedules' THEN
    IF NEW."schemaName" = 'public' AND (NEW."deletedAt" IS NOT NULL OR NEW."deletedWithCompany"
        OR EXISTS (SELECT 1 FROM yosched_dir."companies" c WHERE c."id" = NEW."companyId" AND c."deletedAt" IS NOT NULL)) THEN
      RAISE EXCEPTION 'the first schedule can''t be deleted' USING ERRCODE = 'P0719';
    END IF;
  ELSIF NEW."deletedAt" IS NOT NULL
      AND EXISTS (SELECT 1 FROM yosched_dir."schedules" s WHERE s."companyId" = NEW."id" AND s."schemaName" = 'public') THEN
    RAISE EXCEPTION 'the company of the first schedule can''t be deleted' USING ERRCODE = 'P0719';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "schedules_keep_first"
BEFORE INSERT OR UPDATE ON "schedules"
FOR EACH ROW EXECUTE FUNCTION yosched_dir.keep_first_schedule();

CREATE TRIGGER "companies_keep_first"
BEFORE INSERT OR UPDATE ON "companies"
FOR EACH ROW EXECUTE FUNCTION yosched_dir.keep_first_schedule();

-- A server administrator who can still sign in always remains (card #612 S2a). Usable now also means
-- the schedule holding that access is not deleted, nor its company. The first schedule always counts:
-- it can't be deleted, and first-run recovery restores into it before anything else exists.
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
    JOIN yosched_dir."companies" c ON c."id" = s."companyId"
   WHERE s."status" = 'ready' AND to_regclass(format('%I."users"', s."schemaName")) IS NOT NULL
     AND (s."schemaName" = 'public' OR (s."deletedAt" IS NULL AND c."deletedAt" IS NULL));
  IF parts IS NOT NULL THEN
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM (%s) r JOIN yosched_dir."logins" l ON l."id" = r."loginId" WHERE l."isServerAdmin")', parts)
      INTO usable;
  END IF;
  IF NOT coalesce(usable, false) THEN
    RAISE EXCEPTION 'no server administrator could sign in after this change' USING ERRCODE = 'P0612';
  END IF;
END;
$$;
