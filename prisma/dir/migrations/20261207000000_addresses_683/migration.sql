-- Card #683: every address a company or a schedule has ever had, live or retired. A retired
-- address stays reserved for its own company or schedule: a browser tab left open on it can never
-- reach (or save into) a different one. Only its owner can take it back. Rows are never deleted by
-- the app; they go only with their company or schedule (the cleanup of a run that never became
-- ready). Additive: an older build never reads these tables, and the triggers keep reserving
-- addresses for its inserts too.

CREATE TABLE "company_addresses" (
  "slug" TEXT NOT NULL,
  "companyId" TEXT NOT NULL,
  "live" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "company_addresses_pkey" PRIMARY KEY ("slug"),
  CONSTRAINT "company_addresses_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "company_addresses_companyId_idx" ON "company_addresses"("companyId");
-- Each company has exactly one live address (its slug).
CREATE UNIQUE INDEX "company_addresses_live_key" ON "company_addresses"("companyId") WHERE "live";

CREATE TABLE "schedule_addresses" (
  "companyId" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "scheduleId" TEXT NOT NULL,
  "live" BOOLEAN NOT NULL DEFAULT true,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "schedule_addresses_pkey" PRIMARY KEY ("companyId", "slug"),
  CONSTRAINT "schedule_addresses_scheduleId_fkey" FOREIGN KEY ("scheduleId") REFERENCES "schedules"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "schedule_addresses_scheduleId_idx" ON "schedule_addresses"("scheduleId");
CREATE UNIQUE INDEX "schedule_addresses_live_key" ON "schedule_addresses"("scheduleId") WHERE "live";

-- The addresses there are now.
INSERT INTO "company_addresses" ("slug", "companyId", "live") SELECT "slug", "id", true FROM "companies"
ON CONFLICT DO NOTHING;
INSERT INTO "schedule_addresses" ("companyId", "slug", "scheduleId", "live") SELECT "companyId", "slug", "id", true FROM "schedules"
ON CONFLICT DO NOTHING;

-- A company made, or given a new slug: retire its old address (kept, reserved) and claim the new
-- one. The claim succeeds only when the address is free or already this company's. Otherwise the
-- write fails as a unique violation (23505), which every writer already turns into "taken".
CREATE OR REPLACE FUNCTION yosched_dir.claim_company_address() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  claimed int;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."slug" = OLD."slug" AND NEW."id" = OLD."id" THEN RETURN NULL; END IF;
    UPDATE yosched_dir."company_addresses" SET "live" = false WHERE "slug" = OLD."slug" AND "companyId" = NEW."id";
  END IF;
  INSERT INTO yosched_dir."company_addresses" AS a ("slug", "companyId", "live") VALUES (NEW."slug", NEW."id", true)
  ON CONFLICT ("slug") DO UPDATE SET "live" = true WHERE a."companyId" = EXCLUDED."companyId";
  GET DIAGNOSTICS claimed = ROW_COUNT;
  IF claimed = 0 THEN
    RAISE EXCEPTION 'The company address "%" is taken or was used before', NEW."slug"
      USING ERRCODE = '23505', CONSTRAINT = 'company_addresses_pkey';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "companies_claim_address"
AFTER INSERT OR UPDATE OF "slug", "id" ON "companies"
FOR EACH ROW EXECUTE FUNCTION yosched_dir.claim_company_address();

-- The same for a schedule, whose address is (company, slug).
CREATE OR REPLACE FUNCTION yosched_dir.claim_schedule_address() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  claimed int;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW."slug" = OLD."slug" AND NEW."companyId" = OLD."companyId" AND NEW."id" = OLD."id" THEN RETURN NULL; END IF;
    UPDATE yosched_dir."schedule_addresses" SET "live" = false
      WHERE "companyId" = OLD."companyId" AND "slug" = OLD."slug" AND "scheduleId" = NEW."id";
  END IF;
  INSERT INTO yosched_dir."schedule_addresses" AS a ("companyId", "slug", "scheduleId", "live") VALUES (NEW."companyId", NEW."slug", NEW."id", true)
  ON CONFLICT ("companyId", "slug") DO UPDATE SET "live" = true WHERE a."scheduleId" = EXCLUDED."scheduleId";
  GET DIAGNOSTICS claimed = ROW_COUNT;
  IF claimed = 0 THEN
    RAISE EXCEPTION 'The schedule address "%" is taken or was used before', NEW."slug"
      USING ERRCODE = '23505', CONSTRAINT = 'schedule_addresses_pkey';
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "schedules_claim_address"
AFTER INSERT OR UPDATE OF "slug", "companyId", "id" ON "schedules"
FOR EACH ROW EXECUTE FUNCTION yosched_dir.claim_schedule_address();
