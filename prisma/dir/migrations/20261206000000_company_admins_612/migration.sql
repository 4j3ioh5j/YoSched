-- Card #612 S4: company administrators, and the record of access given and taken away on the
-- manage-access page.

-- A company administrator makes and copies schedules in that company and gives or takes away
-- access to them. It is no access to any schedule's data by itself: they grant themselves a
-- users row like anyone else, and the grant is recorded.
-- No foreign key on loginId (like a schedule's users."loginId"): the logins restore deletes and
-- re-inserts every login, and a cascade would remove the roles with them. A role whose login is
-- gone at commit is removed by the trigger below.
CREATE TABLE "company_admins" (
  "companyId" TEXT NOT NULL,
  "loginId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "createdBy" TEXT,
  CONSTRAINT "company_admins_pkey" PRIMARY KEY ("companyId", "loginId"),
  CONSTRAINT "company_admins_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "company_admins_loginId_idx" ON "company_admins"("loginId");

-- Every grant and revoke made on the manage-access page (history, like login_logs: not backed up).
CREATE TABLE "access_log" (
  "id" TEXT NOT NULL,
  "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "actorLoginId" TEXT NOT NULL,
  "scheduleId" TEXT NOT NULL,
  "targetLoginId" TEXT NOT NULL,
  "action" TEXT NOT NULL,
  "groupName" TEXT,
  CONSTRAINT "access_log_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "access_log_action_check" CHECK ("action" IN ('grant', 'revoke', 'create-login'))
);
CREATE INDEX "access_log_scheduleId_at_idx" ON "access_log"("scheduleId", "at");

-- A login deleted for good takes its company roles with it, at COMMIT: a restore that deletes
-- every login and inserts them again in the same transaction keeps the roles of the logins it
-- puts back. Without this, an older build's restore that leaves a login out would keep its role,
-- and a later restore bringing that login id back would revive it.
CREATE OR REPLACE FUNCTION yosched_dir.drop_orphan_company_admins() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM yosched_dir."logins" WHERE "id" = OLD."id") THEN
    DELETE FROM yosched_dir."company_admins" WHERE "loginId" = OLD."id";
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER "logins_drop_orphan_company_admins"
AFTER DELETE ON "logins" DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW EXECUTE FUNCTION yosched_dir.drop_orphan_company_admins();
