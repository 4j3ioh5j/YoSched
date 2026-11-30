-- Card #611 slice 6b-2b: each downloaded merged file and the cells it holds differently from the
-- upload (sent, not confirmed). Additive: rollback is code-only.
-- CreateTable
CREATE TABLE "merge_exports" (
    "id" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "exportedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "rangeStart" DATE NOT NULL,
    "rangeEnd" DATE NOT NULL,
    "layout" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "confirmedAt" TIMESTAMP(3),
    "confirmedRunId" TEXT,

    CONSTRAINT "merge_exports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_export_cells" (
    "id" TEXT NOT NULL,
    "exportId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "value" TEXT,
    "baselineRevision" TEXT,

    CONSTRAINT "merge_export_cells_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "merge_exports_fileId_idx" ON "merge_exports"("fileId");

-- CreateIndex
CREATE UNIQUE INDEX "merge_export_cells_exportId_staffId_date_key" ON "merge_export_cells"("exportId", "staffId", "date");

-- AddForeignKey
ALTER TABLE "merge_exports" ADD CONSTRAINT "merge_exports_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "merge_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merge_export_cells" ADD CONSTRAINT "merge_export_cells_exportId_fkey" FOREIGN KEY ("exportId") REFERENCES "merge_exports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

