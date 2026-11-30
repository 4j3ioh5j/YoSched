-- Card #629 slice 2: other codes a merged file may write for a shift type. Additive.
CREATE TABLE "merge_code_aliases" (
    "id" TEXT NOT NULL,
    "shiftTypeId" TEXT NOT NULL,
    "alias" TEXT NOT NULL,
    "normalized" TEXT NOT NULL,

    CONSTRAINT "merge_code_aliases_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "merge_code_aliases_normalized_key" ON "merge_code_aliases"("normalized");

CREATE INDEX "merge_code_aliases_shiftTypeId_idx" ON "merge_code_aliases"("shiftTypeId");
