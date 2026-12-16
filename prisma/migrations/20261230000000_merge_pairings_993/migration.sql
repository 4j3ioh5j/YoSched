-- Card #993 P3c: who remembered a pairing and when, "Don't import" remembered, and the cells an upload
-- did not read because of it. Additive only: existing pairings keep NULL stamps ("not recorded"), an
-- older writer leaves NULL and 0, and an older server never reads merge_skip_texts (it asks about those
-- texts again). Rollback is code-only.
ALTER TABLE "merge_code_aliases" ADD COLUMN "createdAt" TIMESTAMP(3);
ALTER TABLE "merge_code_aliases" ADD COLUMN "createdBy" TEXT;
ALTER TABLE "merge_code_aliases" ADD COLUMN "createdById" TEXT;
ALTER TABLE "merge_staff_aliases" ADD COLUMN "createdAt" TIMESTAMP(3);
ALTER TABLE "merge_staff_aliases" ADD COLUMN "createdBy" TEXT;
ALTER TABLE "merge_staff_aliases" ADD COLUMN "createdById" TEXT;
ALTER TABLE "merge_imports" ADD COLUMN "notImported" INTEGER NOT NULL DEFAULT 0;

CREATE TABLE "merge_skip_texts" (
    "id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "alias" TEXT NOT NULL,
    "normalized" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdBy" TEXT,
    "createdById" TEXT,

    CONSTRAINT "merge_skip_texts_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "merge_skip_texts_kind_check" CHECK ("kind" IN ('code', 'name'))
);

CREATE UNIQUE INDEX "merge_skip_texts_kind_normalized_key" ON "merge_skip_texts"("kind", "normalized");
