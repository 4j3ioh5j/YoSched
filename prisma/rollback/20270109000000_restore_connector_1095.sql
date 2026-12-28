-- Rollback of 20270109000000_drop_connector_1095 (card #1095). Re-runnable. No data is lost: the four tables were empty
-- and the connector was off; both come back that way.
-- ORDER (the older Prisma client selects the five settings on every File import read and fails while they are missing):
--   1. stop the app (systemctl stop yosched-app) and keep it stopped, so no schedule is made with the newer shape;
--   2. run this file as the database owner: psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f <this file>
--   3. check out the older code (0.768.0, 39ca69e, or a later build before 0.769.0) and run scripts/server-update.sh,
--      which starts the app.
-- A backup made by 0.769.0 or later is refused by the older build ("newer YoSched").
-- It covers schema public and every schedule the directory lists, deleted-but-kept ones too. An erased schedule's row
-- has no schema any more: it is skipped.
DO $$
DECLARE
  s text;
BEGIN
  FOR s IN SELECT 'public' UNION SELECT "schemaName" FROM yosched_dir.schedules WHERE "schemaName" IS NOT NULL LOOP
    CONTINUE WHEN to_regclass(format('%I.merge_settings', s)) IS NULL;
    PERFORM set_config('search_path', quote_ident(s), true);

    ALTER TABLE "merge_settings" ADD COLUMN IF NOT EXISTS "connectorEnabled" BOOLEAN NOT NULL DEFAULT false,
      ADD COLUMN IF NOT EXISTS "connectorKeyDays" INTEGER NOT NULL DEFAULT 90,
      ADD COLUMN IF NOT EXISTS "connectorFileHours" INTEGER NOT NULL DEFAULT 24,
      ADD COLUMN IF NOT EXISTS "connectorGetKeyDays" INTEGER NOT NULL DEFAULT 7,
      ADD COLUMN IF NOT EXISTS "connectorWritesMinutes" INTEGER NOT NULL DEFAULT 60;

    CREATE TABLE IF NOT EXISTS "connector_keys" (
      "id" TEXT NOT NULL,
      "userId" TEXT NOT NULL,
      "loginId" TEXT NOT NULL,
      "name" VARCHAR(60) NOT NULL,
      "secretHash" CHAR(64) NOT NULL,
      "sv" INTEGER NOT NULL,
      "epochHash" CHAR(16) NOT NULL,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "expiresAt" TIMESTAMP(3) NOT NULL,
      "lastUsedAt" TIMESTAMP(3),
      "revokedAt" TIMESTAMP(3),
      "scope" TEXT NOT NULL DEFAULT 'send',
      CONSTRAINT "connector_keys_pkey" PRIMARY KEY ("id"),
      CONSTRAINT "connector_keys_scope_check" CHECK ("scope" IN ('send', 'send-get')),
      CONSTRAINT "connector_keys_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
    );
    CREATE INDEX IF NOT EXISTS "connector_keys_userId_idx" ON "connector_keys"("userId");

    CREATE TABLE IF NOT EXISTS "connector_files" (
      "userId" TEXT NOT NULL,
      "keyId" TEXT NOT NULL,
      "fileName" VARCHAR(160) NOT NULL,
      "bytes" BYTEA NOT NULL,
      "size" INTEGER NOT NULL,
      "sha256" CHAR(64) NOT NULL,
      "sentAt" TIMESTAMP(3) NOT NULL,
      CONSTRAINT "connector_files_pkey" PRIMARY KEY ("userId"),
      CONSTRAINT "connector_files_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "connector_files_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "connector_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE
    );
    CREATE INDEX IF NOT EXISTS "connector_files_keyId_idx" ON "connector_files"("keyId");

    CREATE TABLE IF NOT EXISTS "connector_writes" (
      "userId" TEXT NOT NULL,
      "loginId" TEXT NOT NULL,
      "exportId" TEXT NOT NULL,
      "sentSha256" CHAR(64) NOT NULL,
      "fileName" VARCHAR(200) NOT NULL,
      "stamp" VARCHAR(80) NOT NULL,
      "rows" JSONB NOT NULL,
      "cells" INTEGER NOT NULL,
      "preparedAt" TIMESTAMP(3) NOT NULL,
      "expiresAt" TIMESTAMP(3) NOT NULL,
      "readAt" TIMESTAMP(3),
      CONSTRAINT "connector_writes_pkey" PRIMARY KEY ("userId"),
      CONSTRAINT "connector_writes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
      CONSTRAINT "connector_writes_exportId_fkey" FOREIGN KEY ("exportId") REFERENCES "merge_exports"("id") ON DELETE CASCADE ON UPDATE CASCADE
    );
    CREATE UNIQUE INDEX IF NOT EXISTS "connector_writes_exportId_key" ON "connector_writes"("exportId");

    CREATE TABLE IF NOT EXISTS "connector_audit" (
      "id" TEXT NOT NULL,
      "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
      "keyId" TEXT NOT NULL,
      "keyName" VARCHAR(60) NOT NULL,
      "userId" TEXT NOT NULL,
      "loginId" TEXT NOT NULL,
      "userName" VARCHAR(120) NOT NULL,
      "kind" VARCHAR(16) NOT NULL,
      "exportId" TEXT,
      "cells" INTEGER NOT NULL DEFAULT 0,
      "outcome" VARCHAR(60) NOT NULL,
      CONSTRAINT "connector_audit_pkey" PRIMARY KEY ("id")
    );
    CREATE INDEX IF NOT EXISTS "connector_audit_userId_at_idx" ON "connector_audit"("userId", "at");

    IF to_regclass(format('%I._prisma_migrations', s)) IS NOT NULL THEN
      DELETE FROM "_prisma_migrations" WHERE migration_name = '20270109000000_drop_connector_1095';
    END IF;
  END LOOP;
END $$;
