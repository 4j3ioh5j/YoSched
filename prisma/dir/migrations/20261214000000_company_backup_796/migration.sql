-- Card #796 slice 1: what a company's own automatic backup and its own key need, made before anything
-- writes them, so this build (the rollback target for the later slices) restores everything they write.
--   company_backup_keys      a company's own backup key (public half only; the key file never stays on
--                            the server). Only a verified key locks files; a key waiting to be checked is
--                            in pending*. Carried in the server's backup (directory format 9).
--   company_backup_settings  the company's automatic backup: on/off, when it was last switched by a person
--                            (autoChosenAt; NULL = never chosen), its time and zone (NULL = the server's)
--                            and how many to keep. Carried in the server's backup.
--   company_backup_status    how the company's automatic backup is going (not backed up).
--   server_backup_settings."autoChosenAt"  when a person last switched the server's automatic backup.
-- Additive: an older build never reads these tables or the column (a rollback is code-only). The tables
-- start empty.

CREATE TABLE "company_backup_keys" (
  "companyId" TEXT NOT NULL,
  "publicKey" TEXT,
  "keyId" TEXT,
  "keyCreatedAt" TIMESTAMP(3),
  "verifiedAt" TIMESTAMP(3),
  "pendingPublicKey" TEXT,
  "pendingKeyId" TEXT,
  "pendingKeyCreatedAt" TIMESTAMP(3),
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "company_backup_keys_pkey" PRIMARY KEY ("companyId"),
  CONSTRAINT "company_backup_keys_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "company_backup_keys_whole" CHECK (("publicKey" IS NULL) = ("keyId" IS NULL) AND ("publicKey" IS NULL) = ("keyCreatedAt" IS NULL)),
  CONSTRAINT "company_backup_keys_verified" CHECK ("verifiedAt" IS NULL OR "publicKey" IS NOT NULL),
  CONSTRAINT "company_backup_keys_key_id" CHECK ("keyId" IS NULL OR "keyId" ~ '^[0-9a-f]{16}$'),
  CONSTRAINT "company_backup_keys_pending_whole" CHECK (("pendingPublicKey" IS NULL) = ("pendingKeyId" IS NULL))
);

CREATE TABLE "company_backup_settings" (
  "companyId" TEXT NOT NULL,
  "autoEnabled" BOOLEAN NOT NULL DEFAULT false,
  "autoChosenAt" TIMESTAMP(3),
  "autoTime" TEXT,
  "timeZone" TEXT,
  "keepDaily" INTEGER NOT NULL DEFAULT 7,
  "keepWeekly" INTEGER NOT NULL DEFAULT 4,
  "keepMonthly" INTEGER NOT NULL DEFAULT 12,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "company_backup_settings_pkey" PRIMARY KEY ("companyId"),
  CONSTRAINT "company_backup_settings_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT "company_backup_settings_time" CHECK ("autoTime" IS NULL OR "autoTime" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  CONSTRAINT "company_backup_settings_keep" CHECK ("keepDaily" BETWEEN 1 AND 366 AND "keepWeekly" BETWEEN 0 AND 520 AND "keepMonthly" BETWEEN 0 AND 240)
);

CREATE TABLE "company_backup_status" (
  "companyId" TEXT NOT NULL,
  "lastAutoAttemptAt" TIMESTAMP(3),
  "lastAutoSuccessAt" TIMESTAMP(3),
  "lastAutoError" TEXT,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "company_backup_status_pkey" PRIMARY KEY ("companyId"),
  CONSTRAINT "company_backup_status_companyId_fkey" FOREIGN KEY ("companyId") REFERENCES "companies"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

ALTER TABLE "server_backup_settings" ADD COLUMN "autoChosenAt" TIMESTAMP(3);
