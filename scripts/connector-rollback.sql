-- Card #1029: run BEFORE rolling the code back past the spreadsheet connector (review #7354).
-- An older build's backup reader finds tables by itself, so connector rows left behind would be put in its
-- backups. This empties every schedule schema's connector tables (they stay, empty; a later roll-forward
-- starts with no keys). Safe to run twice, and on a schedule that never had the tables.
-- Run as the database owner: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/connector-rollback.sql
DO $$
DECLARE
  s text;
  t text;
BEGIN
  FOR s IN SELECT "schemaName" FROM yosched_dir.schedules LOOP
    FOREACH t IN ARRAY ARRAY['connector_audit', 'connector_writes', 'connector_files', 'connector_keys'] LOOP
      IF to_regclass(format('%I.%I', s, t)) IS NOT NULL THEN
        EXECUTE format('DELETE FROM %I.%I', s, t);
      END IF;
    END LOOP;
  END LOOP;
END $$;
