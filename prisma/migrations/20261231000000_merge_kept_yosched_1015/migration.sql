-- Card #1015: cells changed only in YoSched that a Show kept (Settings: Keep YoSched's), so a replay can say how many.
ALTER TABLE "merge_imports" ADD COLUMN "keptYosched" INTEGER NOT NULL DEFAULT 0;
