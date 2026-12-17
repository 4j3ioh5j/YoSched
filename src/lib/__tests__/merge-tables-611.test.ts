import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { EXCLUDED_TABLES } from "@/lib/backup/tables";
import { MERGE_SETTINGS_DEFAULTS, MERGE_BOUNDS } from "@/lib/merge-settings";

// Card #611 slice 3: the merge's tables. Additive only (a rollback is code-only), every one in a
// backup, and no foreign key to staff or shift types, so a staff remove's snapshot and Undo stay
// as they are (see the comments on the models).
const sql = readFileSync(path.join(__dirname, "../../../prisma/migrations/20261214000000_file_merge/migration.sql"), "utf8");
const TABLES = ["merge_settings", "merge_layouts", "merge_files", "merge_baselines", "merge_runs", "merge_run_cells", "merge_staff_aliases"];

describe("the file merge migration", () => {
  it("only creates: no DROP, and no ALTER of an existing table", () => {
    expect(sql).not.toMatch(/\bDROP\b/i);
    const altered = [...sql.matchAll(/ALTER TABLE "([^"]+)"/g)].map((m) => m[1]);
    for (const t of altered) expect(TABLES).toContain(t);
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
  it("one agreed value per file, person and day; deleting a file identity forgets its values", () => {
    expect(sql).toMatch(/UNIQUE INDEX "merge_baselines_fileId_staffId_date_key" ON "merge_baselines"\("fileId", "staffId", "date"\)/);
    expect(sql).toMatch(/"merge_baselines_fileId_fkey" FOREIGN KEY \("fileId"\) REFERENCES "merge_files"\("id"\) ON DELETE CASCADE/);
  });
  it("history outlives its file identity; a run's cells go with the run", () => {
    expect(sql).toMatch(/"merge_runs_fileId_fkey" FOREIGN KEY \("fileId"\) REFERENCES "merge_files"\("id"\) ON DELETE SET NULL/);
    expect(sql).toMatch(/"merge_run_cells_runId_fkey" FOREIGN KEY \("runId"\) REFERENCES "merge_runs"\("id"\) ON DELETE CASCADE/);
  });
  it("the column defaults are the Settings defaults", () => {
    // Card #1029: later migrations add File merge settings too (ALTER TABLE … ADD COLUMN).
    // Card #1029 S2: connectorFileHours. S3: connectorGetKeyDays, connectorWritesMinutes.
    const later = ["20270102000000_connector_keys_1029", "20270103000000_connector_files_1029", "20270105000000_connector_get_1029"]
      .map((m) => readFileSync(path.join(__dirname, `../../../prisma/migrations/${m}/migration.sql`), "utf8")).join("\n");
    const def = (col: string) => (sql + "\n" + later).match(new RegExp(`"${col}" [A-Z]+(?:\\(\\d+\\))? NOT NULL DEFAULT ('?[^,;']*'?)`))?.[1];
    expect(def("connectorEnabled")).toBe(String(MERGE_SETTINGS_DEFAULTS.connectorEnabled));
    expect(def("rangeRule")).toBe(`'${MERGE_SETTINGS_DEFAULTS.rangeRule}'`);
    expect(def("outputFormat")).toBe(`'${MERGE_SETTINGS_DEFAULTS.outputFormat}'`);
    expect(def("exportBlankCells")).toBe(`'${MERGE_SETTINGS_DEFAULTS.exportBlankCells}'`);
    expect(def("hardRuleMode")).toBe(`'${MERGE_SETTINGS_DEFAULTS.hardRuleMode}'`);
    expect(def("fileNamePattern")).toBe(`'${MERGE_SETTINGS_DEFAULTS.fileNamePattern}'`);
    for (const k of Object.keys(MERGE_BOUNDS) as (keyof typeof MERGE_BOUNDS)[]) {
      expect(Number(def(k)), k).toBe(MERGE_SETTINGS_DEFAULTS[k]);
    }
  });
});

// Card #611 slice 6a: agreed-value revisions and the per-run journal of agreed values.
const sql6a = readFileSync(path.join(__dirname, "../../../prisma/migrations/20261216000000_file_merge_baseline_revisions/migration.sql"), "utf8");
describe("the agreed-value revisions migration", () => {
  it("only adds: a nullable column and a new table, no DROP", () => {
    expect(sql6a).not.toMatch(/\bDROP\b/i);
    expect(sql6a).toMatch(/ALTER TABLE "merge_baselines" ADD COLUMN\s+"revision" TEXT;/);
    expect(sql6a).toContain('CREATE TABLE "merge_run_baselines"');
    expect(EXCLUDED_TABLES as readonly string[]).not.toContain("merge_run_baselines");
  });
  it("a run's journal goes with the run, and points at no staff or shift row", () => {
    expect(sql6a).toMatch(/"merge_run_baselines_runId_fkey" FOREIGN KEY \("runId"\) REFERENCES "merge_runs"\("id"\) ON DELETE CASCADE/);
    expect(sql6a).not.toMatch(/REFERENCES "(staff|shift_types|users)"/);
  });
});

// Card #611 slice 6b-2b: each downloaded merged file and the cells it holds (sent, not confirmed).
const sql6b = readFileSync(path.join(__dirname, "../../../prisma/migrations/20261217000000_file_merge_exports/migration.sql"), "utf8");
describe("the merged-file exports migration", () => {
  it("only adds two tables, both backed up, pointing at no staff, shift or user", () => {
    expect(sql6b).not.toMatch(/\bDROP\b|ALTER TABLE "(?!merge_export)/i);
    for (const t of ["merge_exports", "merge_export_cells"]) {
      expect(sql6b).toContain(`CREATE TABLE "${t}"`);
      expect(EXCLUDED_TABLES as readonly string[]).not.toContain(t);
    }
    expect(sql6b).not.toMatch(/REFERENCES "(staff|shift_types|users)"/);
  });
  it("forgetting a file forgets its exports; an export's cells go with it", () => {
    expect(sql6b).toMatch(/"merge_exports_fileId_fkey" FOREIGN KEY \("fileId"\) REFERENCES "merge_files"\("id"\) ON DELETE CASCADE/);
    expect(sql6b).toMatch(/"merge_export_cells_exportId_fkey" FOREIGN KEY \("exportId"\) REFERENCES "merge_exports"\("id"\) ON DELETE CASCADE/);
    expect(sql6b).toMatch(/UNIQUE INDEX "merge_export_cells_exportId_staffId_date_key"/);
  });
});
