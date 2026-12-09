-- Card #854: spacing groups for "Spread out as much as possible". Additive: every marked shift
-- starts in the default group ('' = Main), so runs are unchanged until a shift is moved, and the
-- gap between groups only acts between different groups. Rollback is code-only (older code never
-- reads these columns).
ALTER TABLE "shift_types" ADD COLUMN "spreadGroup" TEXT NOT NULL DEFAULT '';
ALTER TABLE "scheduling_preferences" ADD COLUMN "spreadMixGapDays" INTEGER NOT NULL DEFAULT 3;
