-- Card #1039: the timeline counts decisions by grouping merge_pending_cells on "decisionRunId" (in the listed runs)
-- and "date" (in the month), and Undo looks a run's decided cells up by "decisionRunId". Without this index both
-- scan every pending cell the schedule ever staged. An index only: rollback is code-only (old builds ignore it;
-- DROP INDEX is safe at any time).
CREATE INDEX "merge_pending_cells_decisionRunId_date_idx" ON "merge_pending_cells"("decisionRunId", "date");
