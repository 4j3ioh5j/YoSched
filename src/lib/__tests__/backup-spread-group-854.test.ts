// Card #854: a backup made before spacing groups existed still restores; the two new columns
// then take their defaults (every marked shift in Main, a 3-day gap between groups), which is
// exactly the old behavior. A new backup carries them like any other column (the catalog is
// read from the live database). The columns of cards #1261 and #1266 (sharing by FTE) follow the same rule.
import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { validatePayload, type Catalog, type BackupPayload } from "@/lib/backup/tables";

const HOW = ["shareAllDays", "sharePreferredFirst", "shareFewDaysFirst", "shareExtraRequestsTie", "singleForHours", "ownRequestsOverNext"]; // cards #1266, #1303
const catalog: Catalog = [
  { name: "groups", columns: [{ name: "id", nullable: false, hasDefault: false }, { name: "permissions", nullable: false, hasDefault: true }], fks: [], uniques: [] },
  { name: "users", columns: [{ name: "id", nullable: false, hasDefault: false }, { name: "groupId", nullable: false, hasDefault: false }, { name: "isActive", nullable: false, hasDefault: true }], fks: [{ columns: ["groupId"], refTable: "groups", refColumns: ["id"] }], uniques: [] },
  { name: "shift_types", columns: [
    { name: "id", nullable: false, hasDefault: false },
    { name: "spreadOverMonth", nullable: false, hasDefault: true },
    { name: "spreadGroup", nullable: false, hasDefault: true },
    { name: "shareLimit", nullable: false, hasDefault: true },
    { name: "shareWithShiftId", nullable: true, hasDefault: false },
    { name: "shareRequestsOver", nullable: false, hasDefault: true },
    { name: "pairedWeekendCount", nullable: false, hasDefault: true },
    ...HOW.map((name) => ({ name, nullable: false, hasDefault: true })),
  ], fks: [], uniques: [] },
  { name: "scheduling_preferences", columns: [
    { name: "id", nullable: false, hasDefault: true },
    { name: "spreadRadiusDays", nullable: false, hasDefault: true },
    { name: "spreadMixGapDays", nullable: false, hasDefault: true },
    { name: "requestsBeatWeekdays", nullable: false, hasDefault: true },
  ], fks: [], uniques: [] },
];
const payload = (withNew: boolean): BackupPayload => ({
  format: 1, appVersion: "0.716.0", createdAt: "2026-12-09T00:00:00Z", migrations: ["m1"],
  counts: { groups: 1, users: 1, shift_types: 1, scheduling_preferences: 1 },
  tables: {
    groups: [{ id: "g1", permissions: ["users:edit", "groups:edit", "data:backup"] }],
    users: [{ id: "u1", groupId: "g1", isActive: true }],
    shift_types: [{ id: "st-orc", spreadOverMonth: true, ...(withNew ? { spreadGroup: "ORC only", shareLimit: true, shareWithShiftId: "st-gone", shareRequestsOver: false, pairedWeekendCount: 2, shareAllDays: true, singleForHours: true, ownRequestsOverNext: "auto" } : {}) }],
    scheduling_preferences: [{ id: "default", spreadRadiusDays: 14, ...(withNew ? { spreadMixGapDays: 5, requestsBeatWeekdays: true } : {}) }],
  },
});

describe("backups and spacing groups (card #854)", () => {
  it("an old backup without the columns passes the restore check", () => {
    expect(validatePayload(payload(false), catalog, ["m1", "20261229000000_spread_group_854"])).toMatchObject({ shift_types: 1, scheduling_preferences: 1 });
  });
  it("a new backup with them passes too", () => {
    expect(validatePayload(payload(true), catalog, ["m1", "20261229000000_spread_group_854"])).toMatchObject({ shift_types: 1 });
  });
  it("the migration gives both columns NOT NULL defaults: Main ('') and 3", () => {
    const sql = readFileSync(path.join(__dirname, "../../../prisma/migrations/20261229000000_spread_group_854/migration.sql"), "utf8");
    expect(sql).toMatch(/ALTER TABLE "shift_types" ADD COLUMN "spreadGroup" TEXT NOT NULL DEFAULT '';/);
    expect(sql).toMatch(/ALTER TABLE "scheduling_preferences" ADD COLUMN "spreadMixGapDays" INTEGER NOT NULL DEFAULT 3;/);
  });
  it("card #1261's migration gives its columns defaults that mean off", () => {
    const sql = readFileSync(path.join(__dirname, "../../../prisma/migrations/20270110000000_fte_share_1261/migration.sql"), "utf8");
    expect(sql.match(/^ALTER TABLE .*$/gm)).toEqual([
      `ALTER TABLE "shift_types" ADD COLUMN "shareLimit" BOOLEAN NOT NULL DEFAULT false;`,
      `ALTER TABLE "shift_types" ADD COLUMN "shareWithShiftId" TEXT;`,
      `ALTER TABLE "shift_types" ADD COLUMN "shareRequestsOver" BOOLEAN NOT NULL DEFAULT true;`,
      `ALTER TABLE "shift_types" ADD COLUMN "pairedWeekendCount" INTEGER NOT NULL DEFAULT 1;`,
      `ALTER TABLE "scheduling_preferences" ADD COLUMN "requestsBeatWeekdays" BOOLEAN NOT NULL DEFAULT false;`,
    ]);
  });
  it("card #1266's migration gives its columns defaults that mean off", () => {
    const sql = readFileSync(path.join(__dirname, "../../../prisma/migrations/20270111000000_fte_month_share_1266/migration.sql"), "utf8");
    expect(sql.match(/^ALTER TABLE .*$/gm)).toEqual(HOW.filter((c) => c !== "ownRequestsOverNext").map((c) => `ALTER TABLE "shift_types" ADD COLUMN "${c}" BOOLEAN NOT NULL DEFAULT false;`));
  });
  it("card #1303's migration gives its column a default that means no", () => {
    const sql = readFileSync(path.join(__dirname, "../../../prisma/migrations/20270112000000_own_requests_over_next_1303/migration.sql"), "utf8");
    expect(sql.match(/^ALTER TABLE .*$/gm)).toEqual([`ALTER TABLE "shift_types" ADD COLUMN "ownRequestsOverNext" TEXT NOT NULL DEFAULT 'no';`]);
  });
  it("the restore inserts only the columns each row carries", () => {
    const engine = readFileSync(path.join(__dirname, "../backup/engine.ts"), "utf8");
    expect(engine).toMatch(/const cols = Object\.keys\(chunk\[0\]\)\.map\(q\)\.join\(", "\);/);
  });
});
