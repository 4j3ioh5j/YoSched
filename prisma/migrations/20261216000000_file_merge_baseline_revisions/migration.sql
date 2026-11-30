-- Card #611 slice 6a: agreed values carry the merge run that wrote them, and each run journals the
-- agreed values it wrote, for Undo. Additive: rollback is code-only.
-- AlterTable
ALTER TABLE "merge_baselines" ADD COLUMN     "revision" TEXT;

-- CreateTable
CREATE TABLE "merge_run_baselines" (
    "id" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "date" DATE NOT NULL,
    "existed" BOOLEAN NOT NULL,
    "before" TEXT,
    "beforeRevision" TEXT,
    "after" TEXT,
    "afterRevision" TEXT NOT NULL,

    CONSTRAINT "merge_run_baselines_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "merge_run_baselines_runId_idx" ON "merge_run_baselines"("runId");

-- AddForeignKey
ALTER TABLE "merge_run_baselines" ADD CONSTRAINT "merge_run_baselines_runId_fkey" FOREIGN KEY ("runId") REFERENCES "merge_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;

