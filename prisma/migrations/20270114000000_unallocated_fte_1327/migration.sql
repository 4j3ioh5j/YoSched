-- Card #1327: distribute shifts by unallocated FTE. Additive; old code ignores both.
-- staff_allocations: a fixed part of a person's FTE set aside for one work shift, in percent of THEIR FTE.
-- shift_types.distributeBy: 'unallocated' | 'total' | 'head'; NULL = the department's setting (shiftShareBasis), as before,
-- so nothing changes for any schedule and an older backup restores to what it had.
-- Rollback: code-only. To remove: DROP TABLE "staff_allocations"; ALTER TABLE "shift_types" DROP COLUMN "distributeBy";
CREATE TABLE "staff_allocations" (
    "id" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "shiftTypeId" TEXT NOT NULL,
    "percent" DOUBLE PRECISION NOT NULL,
    CONSTRAINT "staff_allocations_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "staff_allocations_percent_check" CHECK ("percent" > 0 AND "percent" <= 100)
);
CREATE UNIQUE INDEX "staff_allocations_staffId_shiftTypeId_key" ON "staff_allocations"("staffId", "shiftTypeId");
ALTER TABLE "staff_allocations" ADD CONSTRAINT "staff_allocations_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "staff_allocations" ADD CONSTRAINT "staff_allocations_shiftTypeId_fkey" FOREIGN KEY ("shiftTypeId") REFERENCES "shift_types"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "shift_types" ADD COLUMN "distributeBy" TEXT;
