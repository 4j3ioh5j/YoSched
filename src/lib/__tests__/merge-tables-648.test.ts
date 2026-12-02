import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { EXCLUDED_TABLES } from "@/lib/backup/tables";

// Card #648 slice 1: the tables for file differences shown on the schedule. Additive only (a
// rollback is code-only), every one in a backup, no foreign key to staff, shift types or users,
// and one open import per file.
const sql = readFileSync(path.join(__dirname, "../../../prisma/migrations/20261222000000_merge_on_schedule_648/migration.sql"), "utf8");
const TABLES = ["merge_imports", "merge_pending_cells", "merge_pending_notes", "merge_rejections", "merge_run_rejections"];

describe("the merge-on-schedule migration", () => {
  it("only adds: no DROP; the one existing table altered gains a defaulted column", () => {
    expect(sql).not.toMatch(/\bDROP\b/i);
    const altered = [...sql.matchAll(/ALTER TABLE "([^"]+)" ADD COLUMN/g)].map((m) => m[1]);
    expect(altered).toEqual(["merge_files"]);
    expect(sql).toMatch(/ALTER TABLE "merge_files" ADD COLUMN "importGeneration" INTEGER NOT NULL DEFAULT 0;/);
  });
  it("creates each table, and each is backed up", () => {
    for (const t of TABLES) {
      expect(sql).toContain(`CREATE TABLE "${t}"`);
      expect(EXCLUDED_TABLES as readonly string[]).not.toContain(t);
    }
  });
  it("points at no staff, shift type or user row", () => {
    expect(sql).not.toMatch(/REFERENCES "(staff|shift_types|users)"/);
  });
  it("at most one open import per file; a retry key is unique", () => {
    expect(sql).toMatch(/CREATE UNIQUE INDEX "merge_imports_one_open_per_file" ON "merge_imports"\("fileId"\) WHERE "closedAt" IS NULL;/);
    expect(sql).toMatch(/CREATE UNIQUE INDEX "merge_imports_stageKey_key" ON "merge_imports"\("stageKey"\);/);
  });
  it("one rejection and one pending cell per person and day", () => {
    expect(sql).toMatch(/UNIQUE INDEX "merge_rejections_fileId_staffId_date_key" ON "merge_rejections"\("fileId", "staffId", "date"\)/);
    expect(sql).toMatch(/UNIQUE INDEX "merge_pending_cells_importId_staffId_date_key" ON "merge_pending_cells"\("importId", "staffId", "date"\)/);
  });
  it("forgetting a file forgets its imports and rejections; an import's cells and notes go with it; a run's journal with the run", () => {
    expect(sql).toMatch(/"merge_imports_fileId_fkey" FOREIGN KEY \("fileId"\) REFERENCES "merge_files"\("id"\) ON DELETE CASCADE/);
    expect(sql).toMatch(/"merge_rejections_fileId_fkey" FOREIGN KEY \("fileId"\) REFERENCES "merge_files"\("id"\) ON DELETE CASCADE/);
    expect(sql).toMatch(/"merge_pending_cells_importId_fkey" FOREIGN KEY \("importId"\) REFERENCES "merge_imports"\("id"\) ON DELETE CASCADE/);
    expect(sql).toMatch(/"merge_pending_notes_importId_fkey" FOREIGN KEY \("importId"\) REFERENCES "merge_imports"\("id"\) ON DELETE CASCADE/);
    expect(sql).toMatch(/"merge_run_rejections_runId_fkey" FOREIGN KEY \("runId"\) REFERENCES "merge_runs"\("id"\) ON DELETE CASCADE/);
  });
  it("pruning merge history never deletes a rejection (no key from a rejection to a run)", () => {
    expect(sql).not.toMatch(/"merge_rejections_runId_fkey"/);
  });
});
