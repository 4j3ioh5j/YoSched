-- Card #611 slice 5: the key a page sends with Apply, so a retry after a lost reply gets the
-- same merge instead of a second one. Additive: rollback is code-only.
-- AlterTable
ALTER TABLE "merge_runs" ADD COLUMN     "applyKey" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "merge_runs_applyKey_key" ON "merge_runs"("applyKey");

