-- Card #612 S3a: requireTotp and deviceTrustDays moved to the directory (yosched_dir.server_settings,
-- directory migration 20261205000000_server_settings_612). These two columns stay, kept equal to
-- it, for one release, so a rollback to the previous build keeps the policy. This migration's
-- name in a schedule backup's migration list also marks a file made after the move.
--
-- Only the first schedule (schema public) carries the compatibility copy. Elsewhere the
-- functions below do nothing.

COMMENT ON COLUMN "scheduling_preferences"."requireTotp" IS 'Compatibility copy of yosched_dir.server_settings (card 612); written only by its mirror and by builds before 0.672.0';
COMMENT ON COLUMN "scheduling_preferences"."deviceTrustDays" IS 'Compatibility copy of yosched_dir.server_settings (card 612); written only by its mirror and by builds before 0.672.0';

-- The reverse copy: an UPDATE of either column by a build before 0.672.0 (during a rollback)
-- reaches the directory. Not under the mirror flag (the forward mirror's own write), and only
-- when a value changes.
CREATE OR REPLACE FUNCTION mirror_prefs_to_server_settings() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_TABLE_SCHEMA <> 'public' OR coalesce(current_setting('yosched.mirror', true), '') = '1' THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('yosched.mirror', '1', true);
  UPDATE yosched_dir."server_settings"
     SET "requireTotp" = NEW."requireTotp", "deviceTrustDays" = least(greatest(NEW."deviceTrustDays", 1), 365), "updatedAt" = now();
  PERFORM set_config('yosched.mirror', '', true);
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS "prefs_mirror_to_server_settings" ON "scheduling_preferences";
CREATE TRIGGER "prefs_mirror_to_server_settings"
AFTER UPDATE OF "requireTotp", "deviceTrustDays" ON "scheduling_preferences"
FOR EACH ROW
WHEN ((OLD."requireTotp", OLD."deviceTrustDays") IS DISTINCT FROM (NEW."requireTotp", NEW."deviceTrustDays"))
EXECUTE FUNCTION mirror_prefs_to_server_settings();

-- A new row (the upserts that create the settings row with defaults) takes the directory's
-- values, so it never carries a weaker policy than the server's.
CREATE OR REPLACE FUNCTION fill_prefs_from_server_settings() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  s RECORD;
BEGIN
  IF TG_TABLE_SCHEMA <> 'public' THEN
    RETURN NEW;
  END IF;
  SELECT "requireTotp", "deviceTrustDays" INTO s FROM yosched_dir."server_settings" WHERE "id" = 'default';
  IF FOUND THEN
    NEW."requireTotp" := s."requireTotp";
    NEW."deviceTrustDays" := s."deviceTrustDays";
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS "prefs_fill_from_server_settings" ON "scheduling_preferences";
CREATE TRIGGER "prefs_fill_from_server_settings"
BEFORE INSERT ON "scheduling_preferences"
FOR EACH ROW EXECUTE FUNCTION fill_prefs_from_server_settings();
