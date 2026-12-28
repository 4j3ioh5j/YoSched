-- Card #1095 (owner, 2026-12-28): drop what card #1094 retired: the spreadsheet connector's four tables (emptied by
-- 20270108000000_retire_connector_1094) and its five File import settings. Re-runnable. No CASCADE: anything unexpected
-- that depends on them stops the migration. Older backups still carry the five settings: a restore leaves them out
-- (RETIRED_COLUMNS, src/lib/backup/tables.ts).
-- Rollback is NOT code-only: older code selects these columns. Follow the order in
--   prisma/rollback/20270109000000_restore_connector_1095.sql
DROP TABLE IF EXISTS "connector_writes";
DROP TABLE IF EXISTS "connector_files";
DROP TABLE IF EXISTS "connector_keys";
DROP TABLE IF EXISTS "connector_audit";
ALTER TABLE "merge_settings" DROP COLUMN IF EXISTS "connectorEnabled", DROP COLUMN IF EXISTS "connectorKeyDays",
  DROP COLUMN IF EXISTS "connectorFileHours", DROP COLUMN IF EXISTS "connectorGetKeyDays", DROP COLUMN IF EXISTS "connectorWritesMinutes";
