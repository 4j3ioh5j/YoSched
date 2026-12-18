-- Card #1038: how many values an import's Show recorded as agreed (0: none, so the Show wrote no merge run).
-- With the Show's run pruned, the timeline then says "unavailable" instead of 0. NULL: an import made before
-- this column (or by an older build); no backfill. Additive and nullable: rollback is code-only.
ALTER TABLE "merge_imports" ADD COLUMN "agreedAtShow" INTEGER;
