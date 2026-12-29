-- Card #1266: how a shift shared by FTE is shared out, each a setting of the shift. Additive, every default is
-- "off", so runs are unchanged until a department turns one on. Rollback is code-only (older code never reads these).
ALTER TABLE "shift_types" ADD COLUMN "shareAllDays" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "shift_types" ADD COLUMN "sharePreferredFirst" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "shift_types" ADD COLUMN "shareFewDaysFirst" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "shift_types" ADD COLUMN "shareExtraRequestsTie" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "shift_types" ADD COLUMN "singleForHours" BOOLEAN NOT NULL DEFAULT false;
