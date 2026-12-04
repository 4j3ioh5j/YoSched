-- Card #612 S3a: the server's security settings (two-factor required for every login, and how
-- many days a trusted device skips the code) are sign-in policy, so they live in the directory.
-- Until now they were columns of the first schedule's scheduling_preferences; their current
-- values are copied here.
CREATE TABLE "server_settings" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "requireTotp" BOOLEAN NOT NULL DEFAULT false,
  "deviceTrustDays" INTEGER NOT NULL DEFAULT 30,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "server_settings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "server_settings_one_row" CHECK ("id" = 'default'),
  CONSTRAINT "server_settings_trust_days" CHECK ("deviceTrustDays" BETWEEN 1 AND 365)
);

DO $$
BEGIN
  IF to_regclass('public.scheduling_preferences') IS NOT NULL THEN
    INSERT INTO yosched_dir."server_settings" ("id", "requireTotp", "deviceTrustDays", "updatedAt")
    SELECT 'default', coalesce(bool_or(p."requireTotp"), false), least(greatest(coalesce(min(p."deviceTrustDays"), 30), 1), 365), now()
      FROM public."scheduling_preferences" p;
  ELSE
    INSERT INTO yosched_dir."server_settings" ("id") VALUES ('default');
  END IF;
END $$;

-- The mirror, directory → the first schedule's two columns, for one release: a rollback to the
-- previous build (which reads them there) keeps the current policy. The flag yosched.mirror is
-- set only around the mirror's own write, so the reverse trigger on public.scheduling_preferences
-- (schedule migration 20261226000000_server_settings_612) does not echo it back.
CREATE OR REPLACE FUNCTION yosched_dir.mirror_server_settings() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF coalesce(current_setting('yosched.mirror', true), '') = '1' THEN
    RETURN NULL;
  END IF;
  IF to_regclass('public.scheduling_preferences') IS NULL THEN
    RETURN NULL;
  END IF;
  PERFORM set_config('yosched.mirror', '1', true);
  UPDATE public."scheduling_preferences" SET "requireTotp" = NEW."requireTotp", "deviceTrustDays" = NEW."deviceTrustDays"
   WHERE ("requireTotp", "deviceTrustDays") IS DISTINCT FROM (NEW."requireTotp", NEW."deviceTrustDays");
  PERFORM set_config('yosched.mirror', '', true);
  RETURN NULL;
END;
$$;

CREATE TRIGGER "server_settings_mirror"
AFTER UPDATE ON "server_settings"
FOR EACH ROW EXECUTE FUNCTION yosched_dir.mirror_server_settings();
