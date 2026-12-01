-- Card #628: the characters, besides spaces, between names in a list cell. Additive; old code ignores it.
ALTER TABLE "merge_settings" ADD COLUMN "nameSeparators" TEXT NOT NULL DEFAULT ',';
