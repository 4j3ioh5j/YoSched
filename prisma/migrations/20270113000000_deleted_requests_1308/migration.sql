-- Card #1308: a record of deleted requests, shown on the Requests page with Restore. Additive; old code ignores it.
-- Rollback: code-only. To remove: DROP TABLE "deleted_requests";
CREATE TABLE "deleted_requests" (
    "id" TEXT NOT NULL,
    "deletionId" TEXT NOT NULL,
    "staffId" TEXT NOT NULL,
    "startDate" DATE NOT NULL,
    "endDate" DATE NOT NULL,
    "kind" TEXT NOT NULL,
    "shiftTypeIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "leaveShiftTypeId" TEXT,
    "offStrategyOrder" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "strength" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "autoApproved" BOOLEAN NOT NULL DEFAULT false,
    "source" TEXT NOT NULL,
    "receivedAt" TIMESTAMP(3) NOT NULL,
    "approvedAt" TIMESTAMP(3),
    "approvedBy" TEXT,
    "notes" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL,
    "deletedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "deletedBy" TEXT,
    CONSTRAINT "deleted_requests_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "deleted_requests_deletionId_key" ON "deleted_requests"("deletionId");
CREATE INDEX "deleted_requests_staffId_idx" ON "deleted_requests"("staffId");
ALTER TABLE "deleted_requests" ADD CONSTRAINT "deleted_requests_staffId_fkey" FOREIGN KEY ("staffId") REFERENCES "staff"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "deleted_requests" ADD CONSTRAINT "deleted_requests_leaveShiftTypeId_fkey" FOREIGN KEY ("leaveShiftTypeId") REFERENCES "shift_types"("id") ON DELETE SET NULL ON UPDATE CASCADE;
