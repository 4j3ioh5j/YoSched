// Card #993 P3c: pairings carry who/when, "Don't import" is remembered (merge_skip_texts) and an upload
// keeps the cells it did not read. A backup made before restores (stamps NULL, no remembered skips, 0
// not imported); a new backup carries them like any other table (the catalog is read from the live
// database, and every catalog table is emptied before the insert).
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { validatePayload, type Catalog, type BackupPayload } from "@/lib/backup/tables";

const col = (name: string, nullable: boolean, hasDefault: boolean) => ({ name, nullable, hasDefault });
const stamps = [col("createdAt", true, false), col("createdBy", true, false), col("createdById", true, false)];
const catalog: Catalog = [
  { name: "merge_code_aliases", columns: [col("id", false, false), col("shiftTypeId", false, false), col("alias", false, false), col("normalized", false, false), ...stamps], fks: [], uniques: [["normalized"]] },
  { name: "merge_staff_aliases", columns: [col("id", false, false), col("staffId", false, false), col("alias", false, false), col("normalized", false, false), ...stamps], fks: [], uniques: [["normalized"]] },
  { name: "merge_imports", columns: [col("id", false, false), col("fileName", false, false), col("notImported", false, true)], fks: [], uniques: [] },
  { name: "merge_skip_texts", columns: [col("id", false, false), col("kind", false, false), col("alias", false, false), col("normalized", false, false), col("createdAt", false, true), col("createdBy", true, false), col("createdById", true, false)], fks: [], uniques: [["kind", "normalized"]] },
];
const MIGS = ["m1", "20261230000000_merge_pairings_993"];
const payload = (withNew: boolean): BackupPayload => {
  const st = withNew ? { createdAt: "2026-12-16T08:00:00.000Z", createdBy: "Admin", createdById: "u1" } : {};
  const tables: BackupPayload["tables"] = {
    merge_code_aliases: [{ id: "c1", shiftTypeId: "st1", alias: "Cw", normalized: "CW", ...st }],
    merge_staff_aliases: [{ id: "a1", staffId: "s1", alias: "Bob", normalized: "BOB", ...st }],
    merge_imports: [{ id: "i1", fileName: "jan.xlsx", ...(withNew ? { notImported: 3 } : {}) }],
    ...(withNew ? { merge_skip_texts: [{ id: "k1", kind: "code", alias: "zz", normalized: "ZZ", ...st }, { id: "k2", kind: "name", alias: "Guest", normalized: "GUEST", createdAt: "2026-12-16T08:00:00.000Z", createdBy: null, createdById: null }] } : {}),
  };
  return { format: 1, appVersion: "0.727.0", createdAt: "2026-12-16T00:00:00Z", migrations: withNew ? MIGS : ["m1"], counts: Object.fromEntries(Object.entries(tables).map(([k, v]) => [k, v.length])), tables };
};

describe("backups and remembered pairings (card #993 P3c)", () => {
  it("a backup from before passes the restore check (no skip table, no stamps, no count)", () => {
    expect(validatePayload(payload(false), catalog, MIGS)).toMatchObject({ merge_code_aliases: 1, merge_staff_aliases: 1, merge_imports: 1 });
  });
  it("a new backup with them passes too", () => {
    expect(validatePayload(payload(true), catalog, MIGS)).toMatchObject({ merge_skip_texts: 2, merge_imports: 1 });
  });
  it("a new backup is refused by a server without the migration (it would drop the skips)", () => {
    expect(() => validatePayload(payload(true), catalog, ["m1"])).toThrow(/newer YoSched/);
  });
  it("two skips of one kind and text are refused", () => {
    const p = payload(true);
    p.tables.merge_skip_texts = [...p.tables.merge_skip_texts, { ...p.tables.merge_skip_texts[0], id: "k3" }];
    p.counts.merge_skip_texts = 3;
    expect(() => validatePayload(p, catalog, MIGS)).toThrow(/repeats kind, normalized/);
  });
  it("a restore empties every table first, so an older backup leaves no remembered skip behind", () => {
    const engine = readFileSync(path.join(__dirname, "../backup/engine.ts"), "utf8");
    expect(engine).toMatch(/for \(const t of \[\.\.\.order\]\.reverse\(\)\) await db\.exec\(`DELETE FROM \$\{q\(t\)\}`\);/);
    expect(engine).toMatch(/const cols = Object\.keys\(chunk\[0\]\)\.map\(q\)\.join\(", "\);/);
  });
});
