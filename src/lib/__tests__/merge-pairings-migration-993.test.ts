import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { EXCLUDED_TABLES } from "@/lib/backup/tables";

// Card #993 P3c: who/when on pairings, remembered "Don't import", and the cells an upload did not read.
// Additive only, so an older server (a rollback) still runs on the migrated database: every new column is
// nullable or has a default, and the new table is one an older server never reads.
const sql = readFileSync(path.join(__dirname, "../../../prisma/migrations/20261230000000_merge_pairings_993/migration.sql"), "utf8");
const schema = readFileSync(path.join(__dirname, "../../../prisma/schema.prisma"), "utf8");

describe("card #993 P3c: the pairings migration", () => {
  it("only adds: no DROP, no ALTER COLUMN, no RENAME", () => {
    expect(sql).not.toMatch(/\bDROP\b|\bRENAME\b|ALTER COLUMN/i);
    for (const m of sql.matchAll(/ALTER TABLE "([^"]+)" (\w+ \w+)/g)) {
      expect(["merge_code_aliases", "merge_staff_aliases", "merge_imports"]).toContain(m[1]);
      expect(m[2]).toBe("ADD COLUMN");
    }
  });
  it("stamps are nullable, with no default (existing and older-writer rows read as not recorded)", () => {
    for (const t of ["merge_code_aliases", "merge_staff_aliases"]) {
      expect(sql).toContain(`ALTER TABLE "${t}" ADD COLUMN "createdAt" TIMESTAMP(3);`);
      expect(sql).toContain(`ALTER TABLE "${t}" ADD COLUMN "createdBy" TEXT;`);
      expect(sql).toContain(`ALTER TABLE "${t}" ADD COLUMN "createdById" TEXT;`);
    }
  });
  it("an older stage writer gets 0 cells not imported", () => {
    expect(sql).toContain(`ALTER TABLE "merge_imports" ADD COLUMN "notImported" INTEGER NOT NULL DEFAULT 0;`);
  });
  it("one remembered skip per kind and text, of a known kind, backed up, pointing at nothing", () => {
    expect(sql).toContain(`CREATE TABLE "merge_skip_texts"`);
    expect(sql).toMatch(/CHECK \("kind" IN \('code', 'name'\)\)/);
    expect(sql).toMatch(/UNIQUE INDEX "merge_skip_texts_kind_normalized_key" ON "merge_skip_texts"\("kind", "normalized"\)/);
    expect(sql).not.toMatch(/REFERENCES/);
    expect(EXCLUDED_TABLES as readonly string[]).not.toContain("merge_skip_texts");
  });
  it("the schema says the same (the harness builds from it)", () => {
    expect(schema).toMatch(/model MergeSkipText \{[\s\S]*?@@unique\(\[kind, normalized\]\)[\s\S]*?@@map\("merge_skip_texts"\)/);
    expect(schema).toMatch(/notImported\s+Int\s+@default\(0\)/);
  });
});
