-- Card #1029 S3: "Get from YoSched". Additive:
-- * connector_keys.scope ('send' by default: every existing key stays send-only; 'send-get' is made only by
--   an explicit choice);
-- * two File merge settings (the days a key with Get lasts at most, the minutes a prepared list is readable);
-- * connector_writes: each person's one prepared list (transient: never in a backup, deleted with its users row
--   or its export);
-- * connector_audit: every Get and confirm through a key (no foreign keys: kept when a key goes or a restore
--   runs; never in a backup, like login_logs).
-- Rollback is cleanup-first, NOT code-only: run scripts/connector-rollback.sql (it empties every connector table
-- in every schedule schema) BEFORE reverting the code.
-- AlterTable
ALTER TABLE "connector_keys" ADD COLUMN     "scope" TEXT NOT NULL DEFAULT 'send';
ALTER TABLE "connector_keys" ADD CONSTRAINT "connector_keys_scope_check" CHECK ("scope" IN ('send', 'send-get'));

-- AlterTable
ALTER TABLE "merge_settings" ADD COLUMN     "connectorGetKeyDays" INTEGER NOT NULL DEFAULT 7,
ADD COLUMN     "connectorWritesMinutes" INTEGER NOT NULL DEFAULT 60;

-- CreateTable
CREATE TABLE "connector_writes" (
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

    CONSTRAINT "connector_writes_pkey" PRIMARY KEY ("userId")
);

-- CreateTable
CREATE TABLE "connector_audit" (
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

-- CreateIndex
CREATE UNIQUE INDEX "connector_writes_exportId_key" ON "connector_writes"("exportId");

-- CreateIndex
CREATE INDEX "connector_audit_userId_at_idx" ON "connector_audit"("userId", "at");

-- AddForeignKey
ALTER TABLE "connector_writes" ADD CONSTRAINT "connector_writes_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_writes" ADD CONSTRAINT "connector_writes_exportId_fkey" FOREIGN KEY ("exportId") REFERENCES "merge_exports"("id") ON DELETE CASCADE ON UPDATE CASCADE;
