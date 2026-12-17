-- Card #1029 S1: the spreadsheet connector. Additive: two File merge settings (the connector is OFF by
-- default) and the connector keys table. Keys are credentials: never in a backup (EXCLUDED_TABLES), deleted
-- with their users row (a restore deletes and reinserts every users row, so it ends every key).
-- Rollback is cleanup-first, NOT code-only: an older build's backup reader finds tables by itself, so run
-- scripts/connector-rollback.sql (empties connector_keys in every schedule schema) BEFORE reverting the code.
-- AlterTable
ALTER TABLE "merge_settings" ADD COLUMN     "connectorEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "connectorKeyDays" INTEGER NOT NULL DEFAULT 90;

-- CreateTable
CREATE TABLE "connector_keys" (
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

    CONSTRAINT "connector_keys_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "connector_keys_userId_idx" ON "connector_keys"("userId");

-- AddForeignKey
ALTER TABLE "connector_keys" ADD CONSTRAINT "connector_keys_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

