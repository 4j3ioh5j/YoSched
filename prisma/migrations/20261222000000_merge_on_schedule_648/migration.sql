-- Card #648: file differences shown on the schedule (imports, their pending cells and notes),
-- remembered rejections, and each run's rejection journal for Undo. Additive: rollback is code-only.
-- AlterTable
ALTER TABLE "merge_files" ADD COLUMN "importGeneration" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "merge_imports" (
    "id" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "fileHash" TEXT NOT NULL,
    "importKey" TEXT NOT NULL,
    "rangeStart" DATE NOT NULL,
    "rangeEnd" DATE NOT NULL,
    "userId" TEXT,
    "userName" TEXT NOT NULL,
    "generation" INTEGER NOT NULL,
    "stageKey" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closedAt" TIMESTAMP(3),
    "closedByRunId" TEXT,

    CONSTRAINT "merge_imports_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_pending_cells" (
    "id" TEXT NOT NULL,
    "importId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "class" TEXT NOT NULL,
    "proposal" JSONB NOT NULL,
    "proposalKey" TEXT NOT NULL,
    "baselineKnown" BOOLEAN NOT NULL,
    "baseline" TEXT,
    "yoschedAtStage" TEXT,
    "yoschedVersion" TEXT,
    "dedIds" TEXT[],
    "status" TEXT NOT NULL DEFAULT 'pending',
    "revision" TEXT NOT NULL,
    "decisionRunId" TEXT,
    "decidedAt" TIMESTAMP(3),
    "decidedBy" TEXT,

    CONSTRAINT "merge_pending_cells_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_pending_notes" (
    "id" TEXT NOT NULL,
    "importId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "columnId" TEXT,
    "staffId" TEXT,
    "date" DATE NOT NULL,
    "detail" JSONB NOT NULL,

    CONSTRAINT "merge_pending_notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_rejections" (
    "id" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "proposalKey" TEXT NOT NULL,
    "yoschedValue" TEXT,
    "cleared" BOOLEAN NOT NULL DEFAULT false,
    "revision" TEXT NOT NULL,
    "runId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "merge_rejections_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "merge_run_rejections" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "existed" BOOLEAN NOT NULL,
    "beforeCleared" BOOLEAN NOT NULL DEFAULT false,
    "beforeKey" TEXT,
    "beforeYosched" TEXT,
    "beforeRevision" TEXT,
    "beforeRunId" TEXT,
    "afterRevision" TEXT NOT NULL,

    CONSTRAINT "merge_run_rejections_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "merge_imports_stageKey_key" ON "merge_imports"("stageKey");

-- CreateIndex
CREATE INDEX "merge_imports_fileId_idx" ON "merge_imports"("fileId");

-- At most one open import per file (Prisma cannot express a partial index; it is not in the schema).
CREATE UNIQUE INDEX "merge_imports_one_open_per_file" ON "merge_imports"("fileId") WHERE "closedAt" IS NULL;

-- CreateIndex
CREATE UNIQUE INDEX "merge_pending_cells_importId_staffId_date_key" ON "merge_pending_cells"("importId", "staffId", "date");

-- CreateIndex
CREATE INDEX "merge_pending_cells_staffId_date_idx" ON "merge_pending_cells"("staffId", "date");

-- CreateIndex
CREATE INDEX "merge_pending_notes_importId_idx" ON "merge_pending_notes"("importId");

-- CreateIndex
CREATE UNIQUE INDEX "merge_rejections_fileId_staffId_date_key" ON "merge_rejections"("fileId", "staffId", "date");

-- CreateIndex
CREATE INDEX "merge_run_rejections_runId_idx" ON "merge_run_rejections"("runId");

-- AddForeignKey
ALTER TABLE "merge_imports" ADD CONSTRAINT "merge_imports_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "merge_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merge_pending_cells" ADD CONSTRAINT "merge_pending_cells_importId_fkey" FOREIGN KEY ("importId") REFERENCES "merge_imports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merge_pending_notes" ADD CONSTRAINT "merge_pending_notes_importId_fkey" FOREIGN KEY ("importId") REFERENCES "merge_imports"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merge_rejections" ADD CONSTRAINT "merge_rejections_fileId_fkey" FOREIGN KEY ("fileId") REFERENCES "merge_files"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "merge_run_rejections" ADD CONSTRAINT "merge_run_rejections_runId_fkey" FOREIGN KEY ("runId") REFERENCES "merge_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
