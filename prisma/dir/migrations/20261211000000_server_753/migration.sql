-- Card #753 slice A: the server's own name, permanent id and backup settings, tied to no company or
-- schedule. Additive: an older build never reads these columns or tables.
--   server_settings."serverId"    made once per install (24 lowercase hex characters); a first-run
--                                 restore of this server's own backup takes the file's id back.
--   server_settings."serverName"  what the Server page shows and every server backup records.
--   server_backup_settings        the automatic server (logins) backup: on/off, time and the server's
--                                 own time zone, how many to keep, the key (public half only).
--   server_backup_status          how the automatic server backup is going.
-- The two backup tables start EMPTY: the new build fills them the first time it reads them, from the
-- first schedule's backup settings as they are at that moment (not at migrate time, while the older
-- build still runs and may change them).

ALTER TABLE "server_settings" ADD COLUMN "serverId" TEXT NOT NULL DEFAULT substr(replace(gen_random_uuid()::text, '-', ''), 1, 24);
ALTER TABLE "server_settings" ADD COLUMN "serverName" TEXT NOT NULL DEFAULT 'YoSched server';
ALTER TABLE "server_settings" ADD CONSTRAINT "server_settings_server_id" CHECK ("serverId" ~ '^[a-z0-9]{24}$');
ALTER TABLE "server_settings" ADD CONSTRAINT "server_settings_server_name" CHECK (length(btrim("serverName")) BETWEEN 1 AND 100);

CREATE TABLE "server_backup_settings" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "autoEnabled" BOOLEAN NOT NULL DEFAULT false,
  "autoTime" TEXT NOT NULL DEFAULT '02:00',
  "timeZone" TEXT,
  "keepDaily" INTEGER NOT NULL DEFAULT 7,
  "keepWeekly" INTEGER NOT NULL DEFAULT 4,
  "keepMonthly" INTEGER NOT NULL DEFAULT 12,
  "keepSafety" INTEGER NOT NULL DEFAULT 10,
  "publicKey" TEXT,
  "keyId" TEXT,
  "keyCreatedAt" TIMESTAMP(3),
  "verifiedAt" TIMESTAMP(3),
  "pendingPublicKey" TEXT,
  "pendingKeyId" TEXT,
  "pendingKeyCreatedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "server_backup_settings_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "server_backup_settings_one_row" CHECK ("id" = 'default')
);

CREATE TABLE "server_backup_status" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "lastBackupAt" TIMESTAMP(3),
  "lastAutoAttemptAt" TIMESTAMP(3),
  "lastAutoSuccessAt" TIMESTAMP(3),
  "lastAutoError" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "server_backup_status_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "server_backup_status_one_row" CHECK ("id" = 'default')
);
