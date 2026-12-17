-- Card #1030 S3: stamped exports. Additive: how an export is confirmed. Rows made before this are "manual"
-- (Mark as saved by hand, as before). Rollback is code-only: older code never reads or writes the column, and
-- its inserts take the default.
-- AlterTable
ALTER TABLE "merge_exports" ADD COLUMN "confirmMode" TEXT NOT NULL DEFAULT 'manual';
ALTER TABLE "merge_exports" ADD CONSTRAINT "merge_exports_confirmMode_check" CHECK ("confirmMode" IN ('stamp', 'manual', 'stamp-undone'));
