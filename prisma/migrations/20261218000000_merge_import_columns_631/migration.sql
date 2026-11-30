-- Card #631: which columns a merge imports. Additive, with defaults that keep the old behavior
-- (every staff and dedicated column imported), so a rollback is code-only.
ALTER TABLE "merge_settings" ADD COLUMN "importStaffColumns" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "merge_settings" ADD COLUMN "skipDedicatedIds" TEXT[] DEFAULT ARRAY[]::TEXT[];
