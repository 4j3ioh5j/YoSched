import { describe, it, expect } from "vitest";
import { matchScheduleFile, defaultMatchSettings, type MatchContext, type MatchResult, type StaffCell, type InitialsCell, type CellPos } from "../merge-file-match";
import { originalWrites } from "../merge-original";
import { input, NOW } from "./fixtures/export-input";
import type { RawSheet } from "../merge-file-read";
import { diffSchedule, type DiffInput, type DiffRow } from "../merge-file-diff";
import { MERGE_SETTINGS_DEFAULTS, mergeSettingsFromRow, parseMergeSettings, importsFrom } from "../merge-settings";

// Card #631 (the owner, 2026-11-30): "ICU and CARD may be the MOST important things to import ...
// we should specify in settings which columns to merge." Settings › File merge names the columns
// a merge imports: the staff columns (one switch) and each dedicated column. A column not
// imported is still compared and shown, but it never gives a row to pick, never moves an agreed
// value, and never changes what an imported column says.

const D = "2027-01-05";
const at = (col = 1, row = 3): CellPos[] => [{ sheet: "JAN 2027", row, col }];
const code = (shiftTypeId: string): StaffCell => ({ value: { kind: "code", shiftTypeId, text: shiftTypeId.toUpperCase() }, text: shiftTypeId.toUpperCase(), at: at() });
const roster = (staffIds: string[], unknown: string[] = []): InitialsCell => ({ staffIds, unknown, text: [...staffIds, ...unknown].join(" "), at: at(5) });

type Over = {
  staff?: Record<string, StaffCell>;
  ded?: Record<string, InitialsCell>;
  yosched?: Record<string, string>;
  baseline?: Record<string, string | null>;
  imports?: DiffInput["imports"];
};
function run(o: Over) {
  const match: Pick<MatchResult, "staffCells" | "dedCells" | "aggCells" | "countCells"> = {
    staffCells: new Map(Object.entries(o.staff ?? {})),
    dedCells: new Map(Object.entries(o.ded ?? {})),
    aggCells: new Map(),
    countCells: new Map(),
  };
  return diffSchedule({
    match,
    yosched: new Map(Object.entries(o.yosched ?? {})),
    yoschedAgg: new Map(),
    yoschedCount: new Map(),
    baseline: new Map(Object.entries(o.baseline ?? {})),
    imports: o.imports,
  });
}
const brief = (rows: DiffRow[]) => rows.map((r) => [r.staffId, r.date, r.class, r.yosched, r.file]);
const shift = (shiftTypeId: string) => ({ kind: "shift" as const, shiftTypeId });
const ALL = { staff: true, skipDed: new Set<string>() };

describe("the Settings: which columns a merge imports", () => {
  it("by default every staff column and every dedicated column is imported", () => {
    expect(MERGE_SETTINGS_DEFAULTS.importStaffColumns).toBe(true);
    expect(MERGE_SETTINGS_DEFAULTS.skipDedicatedIds).toEqual([]);
    expect(mergeSettingsFromRow(null).importStaffColumns).toBe(true);
  });
  it("a save carries both, checked; a list is trimmed of repeats", () => {
    const r = parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, importStaffColumns: false, skipDedicatedIds: ["icu", "icu", "card"] });
    expect(r.ok && r.value.importStaffColumns).toBe(false);
    expect(r.ok && r.value.skipDedicatedIds).toEqual(["icu", "card"]);
    expect(parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, importStaffColumns: "no" }).ok).toBe(false);
    expect(parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, skipDedicatedIds: [3] }).ok).toBe(false);
    expect(parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, skipDedicatedIds: ["x".repeat(65)] }).ok).toBe(false);
    expect(parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, skipDedicatedIds: Array.from({ length: 201 }, (_, i) => `s${i}`) }).ok).toBe(false);
  });
  it("a page loaded before this change (no such keys) is refused with 'reload', never saved with defaults", () => {
    const old: Record<string, unknown> = { ...MERGE_SETTINGS_DEFAULTS };
    delete old.importStaffColumns;
    delete old.skipDedicatedIds;
    const r = parseMergeSettings(old);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.error).toMatch(/Reload/);
  });
  it("a stored value that is no longer valid falls back to importing", () => {
    const s = mergeSettingsFromRow({ importStaffColumns: "x", skipDedicatedIds: "icu" });
    expect(s.importStaffColumns).toBe(true);
    expect(s.skipDedicatedIds).toEqual([]);
  });
  it("importsFrom gives the diff its switches", () => {
    const i = importsFrom({ ...MERGE_SETTINGS_DEFAULTS, importStaffColumns: false, skipDedicatedIds: ["card"] });
    expect(i.staff).toBe(false);
    expect([...i.skipDed]).toEqual(["card"]);
  });
});

describe("diffSchedule: a dedicated column not imported", () => {
  const skipIcu = { staff: true, skipDed: new Set(["icu"]) };
  it("gives no row, only a 'shown, not imported' entry", () => {
    const r = run({ ded: { [`icu|${D}`]: roster(["a"]) }, yosched: { [`b|${D}`]: "icu" }, imports: skipIcu });
    expect(r.rows).toEqual([]);
    expect(r.equal).toEqual([]);
    expect(r.dedShown).toEqual([{ shiftTypeId: "icu", date: D, onlyInFile: ["a"], onlyInYoSched: ["b"], unknown: [], text: "a", at: at(5) }]);
  });
  it("the same column imported gives the rows (today's behavior)", () => {
    const r = run({ ded: { [`icu|${D}`]: roster(["a"]) }, yosched: { [`b|${D}`]: "icu" }, imports: ALL });
    expect(brief(r.rows)).toEqual([["a", D, "first-sync", null, shift("icu")], ["b", D, "first-sync", "icu", { kind: "none" }]]);
    expect(r.dedShown).toEqual([]);
  });
  it("never turns a staff column into a disagreement: the staff column alone decides", () => {
    // a's own column says OR; ICU (not imported) lists a too.
    const r = run({ staff: { [`a|${D}`]: code("or") }, ded: { [`icu|${D}`]: roster(["a"]) }, imports: skipIcu });
    expect(brief(r.rows)).toEqual([["a", D, "first-sync", null, shift("or")]]);
  });
  it("an agreeing cell there moves no agreed value", () => {
    const r = run({ ded: { [`icu|${D}`]: roster(["a"]) }, yosched: { [`a|${D}`]: "icu" }, imports: skipIcu });
    expect(r.equal).toEqual([]);
    expect(r.dedShown).toEqual([]);
  });
});

describe("diffSchedule: staff columns not imported", () => {
  const noStaff = { staff: false, skipDed: new Set<string>() };
  it("ICU alone decides, against YoSched: adds and removes", () => {
    const r = run({
      staff: { [`a|${D}`]: code("or"), [`b|${D}`]: code("icu") },
      ded: { [`icu|${D}`]: roster(["a"]) },
      yosched: { [`b|${D}`]: "icu" },
      imports: noStaff,
    });
    // a is put on ICU (the staff column's OR is not imported); b, on ICU in YoSched and left off
    // the filled ICU cell, comes off it, though b's own column says ICU.
    expect(brief(r.rows)).toEqual([["a", D, "first-sync", null, shift("icu")], ["b", D, "first-sync", "icu", { kind: "none" }]]);
  });
  it("a staff cell that differs is shown, not offered; one that agrees moves nothing", () => {
    const r = run({ staff: { [`a|${D}`]: code("or"), [`b|${D}`]: code("call") }, yosched: { [`b|${D}`]: "call" }, imports: noStaff });
    expect(r.rows).toEqual([]);
    expect(r.equal).toEqual([]);
    expect(r.staffShown).toEqual([{ staffId: "a", date: D, file: "OR", yosched: null, at: at() }]);
  });
  it("YoSched's own holders still count: a filled ICU cell takes off whoever YoSched has there", () => {
    const r = run({ ded: { [`icu|${D}`]: roster(["a"]) }, yosched: { [`a|${D}`]: "icu", [`c|${D}`]: "icu" }, imports: noStaff });
    expect(brief(r.rows)).toEqual([["c", D, "first-sync", "icu", { kind: "none" }]]);
    expect(r.equal).toEqual([{ staffId: "a", date: D, shiftTypeId: "icu" }]);
  });
});

describe("diffSchedule: a row names the dedicated columns it came from", () => {
  it("the column that listed them, never the shift they hold elsewhere (review #3725)", () => {
    // a's own column says CARD, ICU lists a, YoSched has CARD: the row is ICU's, not CARD's.
    const r = run({ staff: { [`a|${D}`]: code("card") }, ded: { [`icu|${D}`]: roster(["a"]) }, yosched: { [`a|${D}`]: "card" }, imports: ALL });
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].dedIds).toEqual(["icu"]);
  });
  it("a column that took someone off is named too; a staff-only row names none", () => {
    const r = run({ staff: { [`c|${D}`]: code("or") }, ded: { [`icu|${D}`]: roster(["a"]) }, yosched: { [`b|${D}`]: "icu" }, imports: ALL });
    const by = new Map(r.rows.map((x) => [x.staffId, x]));
    expect(by.get("b")!.dedIds).toEqual(["icu"]);
    expect(by.get("c")!.dedIds).toBeUndefined();
  });
});

describe("diffSchedule: no switches given imports everything (older callers)", () => {
  it("is the same as everything ticked", () => {
    const o = { staff: { [`a|${D}`]: code("or") }, ded: { [`icu|${D}`]: roster(["a"]) } };
    expect(run(o)).toEqual(run({ ...o, imports: ALL }));
  });
});

// ------------------------------------------------------------------ the merged file (original layout)


describe("the merged file in the upload's own layout leaves a column not imported as it is", () => {
  const R = { start: "2026-01-01", end: "2026-01-31" };
  const staff = input().staff.map((p) => ({ id: p.id, initials: p.initials, name: p.initials, aliases: [] as string[] }));
  const mctx: MatchContext = {
    staff,
    shiftTypes: input().shiftTypes.map((s) => ({ id: s.id, code: s.code, dedicatedColumn: !!s.dedicatedColumn, isOffShift: s.isOffShift })),
    aggColumns: [], countColumns: [], settings: defaultMatchSettings("MM-DD" as never), layout: null, range: R,
  };
  const icu = input().shiftTypes.find((s) => s.dedicatedColumn)!;
  const rows = [["DATE", staff[0].initials, icu.code], ["2026-01-03", "ZZ", "QQ"]] as RawSheet["rows"];
  const read = { ok: true as const, kind: "csv" as const, sheets: [{ name: "MD", rows }] } as never;
  const match = matchScheduleFile((read as { sheets: RawSheet[] }).sheets, mctx);
  const cols = (over: Record<string, unknown>) =>
    originalWrites({ read, match, input: input(), range: R, settings: { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" as const, ...over }, now: NOW, allInitials: staff.map((s) => s.initials) })
      .map((w) => w.col).sort();
  it("everything imported: both columns get YoSched's value", () => {
    expect(cols({})).toEqual([1, 2]);
  });
  it("staff columns not imported: only the dedicated column is written", () => {
    expect(cols({ importStaffColumns: false })).toEqual([2]);
  });
  it("the dedicated column not imported: only the staff column is written", () => {
    expect(cols({ skipDedicatedIds: [icu.id] })).toEqual([1]);
  });
});
