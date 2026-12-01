-- Card #640: whether the merge review asks about names it cannot read in list columns (off).
ALTER TABLE "merge_settings" ADD COLUMN "askListNames" BOOLEAN NOT NULL DEFAULT false;
