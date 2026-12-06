-- Card #719 slice 2b: erase for good. A server administrator erases a deleted schedule or company: its
-- storage area (schema s_<id>) is dropped, its directory row stays as a tombstone (status 'erased') that
-- keeps every address it ever had, so no new schedule or company can ever take them. Additive: a wider
-- check, two nullable columns, and a trigger that fires only on erased rows or the move into 'erased'
-- (an older build writes neither; it filters status 'ready' / 'active', so it never sees a tombstone).
--   schedules."erasedAt"  set when the schedule was erased (deletedAt is kept);
--   companies."erasedAt"  set when the company was erased (deletedAt is kept).

ALTER TABLE "schedules" DROP CONSTRAINT "schedules_status_check";
ALTER TABLE "schedules" ADD CONSTRAINT "schedules_status_check" CHECK ("status" IN ('provisioning', 'rebuilding', 'ready', 'failed', 'archived', 'erased'));
ALTER TABLE "schedules" ADD COLUMN "erasedAt" TIMESTAMPTZ(3);
ALTER TABLE "companies" ADD COLUMN "erasedAt" TIMESTAMPTZ(3);

-- A tombstone is for good (SQLSTATE P0720), whoever writes (a restore, a rebuild, an older build, a raw
-- statement):
--   * it can't be deleted (the cascade would free its addresses);
--   * it can't leave 'erased', and its id, company and storage name can't change;
--   * a row becomes (or is inserted as) 'erased' only with deletedAt and erasedAt set, never the first
--     schedule (schema public) nor its company; a company only once none of its schedules is left unerased;
--   * no schedule that isn't erased belongs to an erased company.
-- Deliberately not frozen: name, slug and deletedAt (an older build's logins restore may write them; the
-- new build never does, and heals deletedAt).
-- One function per table: plpgsql resolves every NEW."column" named in an expression, so a shared function
-- must never name a column the other table lacks.
CREATE OR REPLACE FUNCTION yosched_dir.keep_erased_schedule() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'erased' THEN
      RAISE EXCEPTION 'an erased schedule stays (its addresses stay reserved)' USING ERRCODE = 'P0720';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD."status" = 'erased' THEN
      IF NEW."status" IS DISTINCT FROM 'erased' OR NEW."id" <> OLD."id" OR NEW."erasedAt" IS NULL
          OR NEW."companyId" <> OLD."companyId" OR NEW."schemaName" <> OLD."schemaName" THEN
        RAISE EXCEPTION 'an erased schedule can''t come back or move' USING ERRCODE = 'P0720';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  IF NEW."status" = 'erased' THEN
    IF NEW."deletedAt" IS NULL OR NEW."erasedAt" IS NULL THEN
      RAISE EXCEPTION 'only a deleted schedule can be erased' USING ERRCODE = 'P0720';
    END IF;
    IF NEW."schemaName" = 'public' THEN
      RAISE EXCEPTION 'the first schedule can''t be erased' USING ERRCODE = 'P0720';
    END IF;
  ELSIF EXISTS (SELECT 1 FROM yosched_dir."companies" c WHERE c."id" = NEW."companyId" AND c."status" = 'erased') THEN
    RAISE EXCEPTION 'an erased company has no schedule that isn''t erased' USING ERRCODE = 'P0720';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION yosched_dir.keep_erased_company() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD."status" = 'erased' THEN
      RAISE EXCEPTION 'an erased company stays (its addresses stay reserved)' USING ERRCODE = 'P0720';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD."status" = 'erased' THEN
      IF NEW."status" IS DISTINCT FROM 'erased' OR NEW."id" <> OLD."id" OR NEW."erasedAt" IS NULL THEN
        RAISE EXCEPTION 'an erased company can''t come back' USING ERRCODE = 'P0720';
      END IF;
      RETURN NEW;
    END IF;
  END IF;
  IF NEW."status" = 'erased' THEN
    IF NEW."deletedAt" IS NULL OR NEW."erasedAt" IS NULL THEN
      RAISE EXCEPTION 'only a deleted company can be erased' USING ERRCODE = 'P0720';
    END IF;
    IF EXISTS (SELECT 1 FROM yosched_dir."schedules" s WHERE s."companyId" = NEW."id" AND s."schemaName" = 'public') THEN
      RAISE EXCEPTION 'the company of the first schedule can''t be erased' USING ERRCODE = 'P0720';
    END IF;
    IF EXISTS (SELECT 1 FROM yosched_dir."schedules" s WHERE s."companyId" = NEW."id" AND s."status" <> 'erased') THEN
      RAISE EXCEPTION 'a company is erased only after all its schedules' USING ERRCODE = 'P0720';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER "schedules_keep_erased"
BEFORE INSERT OR UPDATE OR DELETE ON "schedules"
FOR EACH ROW EXECUTE FUNCTION yosched_dir.keep_erased_schedule();

CREATE TRIGGER "companies_keep_erased"
BEFORE INSERT OR UPDATE OR DELETE ON "companies"
FOR EACH ROW EXECUTE FUNCTION yosched_dir.keep_erased_company();
