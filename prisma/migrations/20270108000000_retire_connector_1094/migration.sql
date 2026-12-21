-- Card #1094 (owner, 2026-12-21): the spreadsheet connector is removed. Data only, re-runnable, and safe on a schema
-- without the connector tables. The tables and the five merge_settings columns STAY (empty / off) so a rollback to
-- 0.767.2 needs no SQL: that build finds the connector off and no key. A later card drops them.
-- 1. A prepared Get that no spreadsheet ever read is the record of a file nobody wrote: it goes (its cells cascade),
--    as the connector's own sweep deleted it when it expired. One a spreadsheet read stays: it is stamped, and its
--    stamp confirms it on that workbook's next Import like any stamped export.
-- 2. Every connector row goes. Keys are credentials: every installed macro stops at once.
-- 3. The connector setting is off.
DO $$
DECLARE
  s text := current_schema();
  t text;
BEGIN
  IF to_regclass(format('%I.%I', s, 'connector_writes')) IS NOT NULL AND to_regclass(format('%I.%I', s, 'merge_exports')) IS NOT NULL THEN
    EXECUTE format('DELETE FROM %I.merge_exports e USING %I.connector_writes w WHERE w."exportId" = e.id AND w."readAt" IS NULL AND e."confirmedAt" IS NULL', s, s);
  END IF;
  FOREACH t IN ARRAY ARRAY['connector_audit', 'connector_writes', 'connector_files', 'connector_keys'] LOOP
    IF to_regclass(format('%I.%I', s, t)) IS NOT NULL THEN
      EXECUTE format('DELETE FROM %I.%I', s, t);
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = s AND table_name = 'merge_settings' AND column_name = 'connectorEnabled') THEN
    EXECUTE format('UPDATE %I.merge_settings SET "connectorEnabled" = false', s);
  END IF;
END $$;
