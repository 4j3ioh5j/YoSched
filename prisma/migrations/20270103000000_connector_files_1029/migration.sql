-- Card #1029 S2: "Send to YoSched". Additive: one File merge setting (the hours a sent workbook is kept) and
-- the table holding each person's last workbook sent from their spreadsheet. Transient input: never in a
-- backup (EXCLUDED_TABLES), deleted with its users row (a restore) or its key (cascade).
-- Rollback is cleanup-first, NOT code-only: run scripts/connector-rollback.sql (it empties connector_files and
-- connector_keys in every schedule schema) BEFORE reverting the code.
-- AlterTable
ALTER TABLE "merge_settings" ADD COLUMN     "connectorFileHours" INTEGER NOT NULL DEFAULT 24;

-- CreateTable
CREATE TABLE "connector_files" (
    "userId" TEXT NOT NULL,
    "keyId" TEXT NOT NULL,
    "fileName" VARCHAR(160) NOT NULL,
    "bytes" BYTEA NOT NULL,
    "size" INTEGER NOT NULL,
    "sha256" CHAR(64) NOT NULL,
    "sentAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "connector_files_pkey" PRIMARY KEY ("userId")
);

-- CreateIndex
CREATE INDEX "connector_files_keyId_idx" ON "connector_files"("keyId");

-- AddForeignKey
ALTER TABLE "connector_files" ADD CONSTRAINT "connector_files_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "connector_files" ADD CONSTRAINT "connector_files_keyId_fkey" FOREIGN KEY ("keyId") REFERENCES "connector_keys"("id") ON DELETE CASCADE ON UPDATE CASCADE;
