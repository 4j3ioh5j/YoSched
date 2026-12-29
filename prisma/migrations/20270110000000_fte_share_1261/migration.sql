-- Card #1261: share shifts by FTE. Additive, every default means "off", so runs are unchanged until a
-- department turns a setting on. shareWithShiftId has no foreign key on purpose (a self-reference
-- would need an insert order inside the restore): the app checks it, the engine ignores one that is
-- gone. Rollback is code-only (older code never reads these columns).
ALTER TABLE "shift_types" ADD COLUMN "shareLimit" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "shift_types" ADD COLUMN "shareWithShiftId" TEXT;
ALTER TABLE "shift_types" ADD COLUMN "shareRequestsOver" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "shift_types" ADD COLUMN "pairedWeekendCount" INTEGER NOT NULL DEFAULT 1;
ALTER TABLE "scheduling_preferences" ADD COLUMN "requestsBeatWeekdays" BOOLEAN NOT NULL DEFAULT false;
