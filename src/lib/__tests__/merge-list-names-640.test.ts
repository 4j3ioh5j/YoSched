import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { matchScheduleFile, defaultMatchSettings, type MatchContext } from "../merge-file-match";
import type { RawSheet } from "../merge-file-read";
import { computeReview, type MergeData } from "../merge-review-run";
import { MERGE_SETTINGS_DEFAULTS, parseMergeSettings, mergeSettingsFromRow, matchSettingsFrom } from "../merge-settings";

// Card #640 (the owner, 2026-12-01): list columns such as OTHER are never merged, so for now the
// review only shows their differences and never asks who a name there is. A setting records the
// choice ("Ask about names YoSched can't read in list columns", off) so it can be turned on later.
// Dedicated columns (ICU) are merged, so they keep asking.

const STAFF = [
  { id: "pn", initials: "PN", name: "Pat", aliases: [] as string[] },
  { id: "cw", initials: "CW", name: "Cy", aliases: [] as string[] },
  { id: "nh", initials: "NH", name: "Nan", aliases: [] as string[] },
];
const ST = [
  { id: "icu", code: "ICU", dedicatedColumn: true, isOffShift: false },
  { id: "x", code: "X", dedicatedColumn: false, isOffShift: true },
];
const AGG = [{ id: "other", label: "OTHER" }];
const settings = (ask?: boolean) => ({ ...defaultMatchSettings("MM-DD" as never), nameSeparators: ",:", ...(ask === undefined ? {} : { askListNames: ask }) });
const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
  staff: STAFF, shiftTypes: ST, aggColumns: AGG, countColumns: [], settings: settings(), layout: null,
  range: { start: "2027-01-01", end: "2027-01-31" }, ...over,
});
const d = (iso: string) => ({ date: iso });
const sheet = (rows: [string, string, string][]): RawSheet => ({ name: "JAN 2027", rows: [["DATE", "ICU", "OTHER"], ...rows.map(([iso, a, b]) => [d(iso), a, b])] as RawSheet["rows"] });
// "CWr" only in OTHER; "ZZ" in both ICU (row 2) and OTHER (row 3).
const FILE = [sheet([["2027-01-04", "NH", "PN:CWr"], ["2027-01-05", "ZZ", "NH:CWr"], ["2027-01-06", "", "ZZ"]])];

describe("the matcher: list columns are not asked about unless the setting says so", () => {
  it("absent or off: no name from OTHER is asked, no 'no one's initials' line for it; the cell keeps its unknowns", () => {
    for (const ask of [undefined, false]) {
      const m = matchScheduleFile(FILE, ctx({ settings: settings(ask) }));
      expect(m.unknownNames.map((u) => u.normalized), String(ask)).toEqual(["ZZ"]);
      expect(m.unknownNames[0].cells, String(ask)).toEqual([{ sheet: "JAN 2027", row: 2, col: 1 }]);
      expect(m.flags.filter((f) => f.code === "unknown-initials").map((f) => f.message), String(ask)).toEqual([expect.stringMatching(/^ZZ in B3 /)]);
      expect(m.aggCells.get("other|2027-01-04")?.unknown).toEqual(["CWr"]);
      expect(m.aggCells.get("other|2027-01-06")?.unknown).toEqual(["ZZ"]);
    }
  });
  it("on: OTHER is asked about too (the card #628 behavior)", () => {
    const m = matchScheduleFile(FILE, ctx({ settings: settings(true) }));
    expect(m.unknownNames.map((u) => u.normalized)).toEqual(["CWR", "ZZ"]);
    expect(m.unknownNames[1].cells).toEqual([{ sheet: "JAN 2027", row: 2, col: 1 }, { sheet: "JAN 2027", row: 3, col: 2 }]);
    expect(m.flags.filter((f) => f.code === "unknown-initials")).toHaveLength(4);
  });
  it("picks and remembered names still read OTHER cells when off", () => {
    const m = matchScheduleFile(FILE, ctx({ names: { CWR: "cw" } }));
    expect(m.aggCells.get("other|2027-01-04")?.staffIds).toEqual(["pn", "cw"]);
    const staff = STAFF.map((s) => (s.id === "cw" ? { ...s, aliases: ["CWr"] } : s));
    expect(matchScheduleFile(FILE, ctx({ staff })).aggCells.get("other|2027-01-05")?.staffIds).toEqual(["nh", "cw"]);
  });
  it("pickedNames: a picked name is listed only where it is asked (review #3781)", () => {
    const off = matchScheduleFile(FILE, ctx({ names: { CWR: "cw", ZZ: "nh" } }));
    expect(off.pickedNames).toEqual(["ZZ"]);
    const on = matchScheduleFile(FILE, ctx({ settings: settings(true), names: { CWR: "cw", ZZ: "nh" } }));
    expect(on.pickedNames).toEqual(["CWR", "ZZ"]);
  });
});

const snap = () => ({
  prefs: null,
  staff: STAFF.map((s) => ({ id: s.id, initials: s.initials, name: s.name, isActive: true })),
  aliases: [], shiftTypes: ST.map((s) => ({ ...s, isLeave: false })), aggColumns: AGG, countColumns: [], layouts: [], baselines: [], file: null, cells: [],
  auto: { staff: [], shiftTypes: [], payPeriods: [], holidays: [], staffOverrides: [], schedulingPreferences: {}, followRules: [], scheduleRequests: [], staffingRequirements: [], requiredFollowers: [] },
  caps: { capOf: () => null, dayFull: () => null },
  printStaff: STAFF.map((s) => ({ id: s.id, initials: s.initials, employmentTypeId: "et1", isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } })),
  printRules: [], printAggs: [], codeAliases: [],
}) as unknown as MergeData;
const review = (s: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
  const r = computeReview({ fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start: "2027-01-04", end: "2027-01-06" }, fileId: null, settings: { ...MERGE_SETTINGS_DEFAULTS, nameSeparators: ",:", ...s }, ...extra } as never, FILE, "h", snap(), { defaults: true });
  if (!r.ok) throw new Error(r.error);
  return r;
};

describe("the review", () => {
  it("off by default: asks only about ICU names; OTHER still shows its differences with 'not known'", () => {
    const r = review({});
    expect((r.review.unknownNames as { normalized: string }[]).map((u) => u.normalized)).toEqual(["ZZ"]);
    const lists = r.review.listDiffs as { date: string; unknown: string[] }[];
    expect(lists.find((x) => x.date === "2027-01-04")?.unknown).toEqual(["CWr"]);
  });
  it("the setting changes nothing Apply reads: the same review key on and off", () => {
    expect(review({ askListNames: true }).importKey).toBe(review({ askListNames: false }).importKey);
    expect(review({ askListNames: true }, { names: { CWR: "cw" } }).importKey).toBe(review({}, { names: { CWR: "cw" } }).importKey);
  });
  it("returns pickedNames for the window", () => {
    expect(review({}, { names: { CWR: "cw", ZZ: "nh" } }).review.pickedNames).toEqual(["ZZ"]);
  });
});

describe("Settings: ask about names in list columns", () => {
  it("is off by default and for an older row", () => {
    expect(MERGE_SETTINGS_DEFAULTS.askListNames).toBe(false);
    expect(mergeSettingsFromRow(null).askListNames).toBe(false);
    expect(mergeSettingsFromRow({ askListNames: true }).askListNames).toBe(true);
  });
  it("takes true or false only", () => {
    const r = parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, askListNames: true });
    expect(r.ok && r.value.askListNames).toBe(true);
    for (const bad of ["yes", 1, null]) expect(parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, askListNames: bad }).ok, String(bad)).toBe(false);
  });
  it("reaches the matcher", () => {
    expect(matchSettingsFrom({ ...MERGE_SETTINGS_DEFAULTS, askListNames: true }, "MM-DD" as never).askListNames).toBe(true);
    expect(matchSettingsFrom(MERGE_SETTINGS_DEFAULTS, "MM-DD" as never).askListNames).toBe(false);
  });
});

describe("the screens (source pins)", () => {
  const src = (p: string) => readFileSync(join(__dirname, "..", "..", p), "utf8");
  it("Settings › File merge has the checkbox", () => {
    const s = src("app/settings/file-merge-section.tsx");
    expect(s).toMatch(/checked=\{draft\.askListNames\}/);
    expect(s).toMatch(/Ask about names YoSched can&apos;t read in list columns/);
  });
  it("the window keeps a picked name only while the server still asks about it", () => {
    expect(src("lib/merge-dialog-text.ts")).toMatch(/rv\.pickedNames === undefined \|\| rv\.pickedNames\.includes\(u\.normalized\)/);
    expect(src("app/merge-file-dialog.tsx")).toMatch(/keepPickedNames\(/);
  });
  it("the migration adds the column, off", () => {
    expect(src("../prisma/migrations/20261221000000_merge_ask_list_names_640/migration.sql")).toMatch(/ADD COLUMN "askListNames" BOOLEAN NOT NULL DEFAULT false/);
  });
});
