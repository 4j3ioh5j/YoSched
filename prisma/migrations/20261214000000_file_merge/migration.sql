-- Card #611 slice 3: the schedule-file merge (Settings › File merge, saved layouts, file identities,
-- agreed values, history for Undo, other header names). Additive only: new tables, nothing
-- existing changes, so a rollback is code-only (older code never reads these tables).
-- CreateTable
CREATE TABLE "merge_settings" (
    "id" TEXT NOT NULL DEFAULT 'default',
    "rangeRule" TEXT NOT NULL DEFAULT 'next-month',
    "rangeDays" INTEGER NOT NULL DEFAULT 28,
    "pickYoschedOnly" TEXT NOT NULL DEFAULT 'yosched',
    "pickFileOnly" TEXT NOT NULL DEFAULT 'file',
    "pickConflict" TEXT NOT NULL DEFAULT 'ask',
    "pickFirstSync" TEXT NOT NULL DEFAULT 'ask',
    "exportBlankCells" TEXT NOT NULL DEFAULT 'fill',
    "staffMatchKey" TEXT NOT NULL DEFAULT 'initials',
    "dateHeaders" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "dayHeaders" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "dateFormats" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "dayColumn" TEXT NOT NULL DEFAULT 'auto',
    "sheetNamePattern" TEXT,
    "headerSearchRows" INTEGER NOT NULL DEFAULT 10,
    "outputFormat" TEXT NOT NULL DEFAULT 'yosched',
    "fileNamePattern" TEXT NOT NULL DEFAULT '{original} merged {date}',
    "maxUploadMb" INTEGER NOT NULL DEFAULT 10,
    "maxUnzippedMb" INTEGER NOT NULL DEFAULT 100,
    "maxSheets" INTEGER NOT NULL DEFAULT 60,
    "maxRows" INTEGER NOT NULL DEFAULT 2000,
    "maxCells" INTEGER NOT NULL DEFAULT 500000,
    "historyDays" INTEGER NOT NULL DEFAULT 365,
    "fileDays" INTEGER NOT NULL DEFAULT 30,
    "hardRuleMode" TEXT NOT NULL DEFAULT 'warn',
    "extraPermission" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "merge_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_layouts" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "headerSignature" TEXT NOT NULL,
    "columns" JSONB NOT NULL,
    "dateCol" INTEGER,
    "csvDelimiter" TEXT,
    "csvEncoding" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "merge_layouts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_files" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "layoutId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "merge_files_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_baselines" (
    "id" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "value" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "merge_baselines_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_runs" (
    "id" TEXT NOT NULL,
    "fileId" TEXT,
    "fileLabel" TEXT NOT NULL,
    "userId" TEXT,
    "userName" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileHash" TEXT NOT NULL,
    "rangeStart" DATE NOT NULL,
    "rangeEnd" DATE NOT NULL,
    "direction" TEXT NOT NULL,
    "counts" JSONB NOT NULL,
    "undoState" TEXT NOT NULL DEFAULT 'none',
    "undoneAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "merge_runs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_run_cells" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "before" JSONB,
    "after" JSONB,
    "follower" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "merge_run_cells_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_staff_aliases" (
    "id" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "alias" TEXT NOT NULL,
    "normalized" TEXT NOT NULL,

    CONSTRAINT "merge_staff_aliases_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "merge_layouts_name_key" ON "merge_layouts"("name");

-- CreateIndex
CREATE INDEX "merge_layouts_headerSignature_idx" ON "merge_layouts"("headerSignature");

-- CreateIndex
CREATE UNIQUE INDEX "merge_files_name_key" ON "merge_files"("name");

-- CreateIndex
CREATE UNIQUE INDEX "merge_baselines_fileId_staffId_date_key" ON "merge_baselines"("fileId", "staffId", "date");

-- CreateIndex
CREATE INDEX "merge_runs_createdAt_idx" ON "merge_runs"("createdAt");

-- CreateIndex
CREATE INDEX "merge_run_cells_runId_idx" ON "merge_run_cells"("runId");

-- CreateIndex
CREATE UNIQUE INDEX "merge_staff_aliases_staffId_normalized_key" ON "merge_staff_aliases"("staffId", "normalized");

-- AddForeignKey
ALTER TABLE "merge_files" ADD CONSTRAINT "merge_files_layoutId_fkey" FOREIGN KEY ("layoutId") REFERENCES "merge_layouts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merge_baselines" ADD CONSTRAINT "merge_baselines_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "merge_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merge_runs" ADD CONSTRAINT "merge_runs_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "merge_files"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merge_run_cells" ADD CONSTRAINT "merge_run_cells_runId_fkey" FOREIGN KEY ("runId") REFERENCES "merge_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

