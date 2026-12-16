-- Card #1021: a named file's column answers and its date column, remembered on each Show. Additive
-- only: an older server never reads the table (it asks the columns again), so rollback is code-only.
-- Cascades with its file (Forget in Settings deletes them with the agreed values).
CREATE TABLE "merge_file_columns" (
    "id" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "header" TEXT NOT NULL,
    "normalized" TEXT NOT NULL,
    "target" JSONB NOT NULL,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "merge_file_columns_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "merge_file_columns_role_check" CHECK ("role" IN ('column', 'date'))
);

CREATE UNIQUE INDEX "merge_file_columns_fileId_role_normalized_key" ON "merge_file_columns"("fileId", "role", "normalized");

ALTER TABLE "merge_file_columns" ADD CONSTRAINT "merge_file_columns_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "merge_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;
