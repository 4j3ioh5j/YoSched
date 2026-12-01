import { describe, it, expect } from "vitest";
import {
  MERGE_SETTINGS_DEFAULTS,
  MERGE_BOUNDS,
  parseMergeSettings,
  mergeSettingsFromRow,
  matchSettingsFrom,
  readLimitsFrom,
  defaultMergeRange,
  mergeFileName,
  mayMerge,
  defaultPick,
  MERGE_EXTRA_PERMISSIONS,
  type MergeSettings,
} from "@/lib/merge-settings";
import { DEFAULT_READ_LIMITS } from "@/lib/merge-file-read";
import { defaultMatchSettings } from "@/lib/merge-file-match";

// Card #611 slice 3: the Settings › File merge section. Every choice the merge makes that a
// department could want differently is a Setting; these are its rules (no database here).

const full = (over: Partial<MergeSettings> = {}): MergeSettings => ({ ...MERGE_SETTINGS_DEFAULTS, ...over });

describe("defaults (the owner's 11-30 answers)", () => {
  it("YoSched's own format, blanks filled from YoSched, warn on hard rules, schedule editors may merge", () => {
    expect(MERGE_SETTINGS_DEFAULTS.outputFormat).toBe("yosched");
    expect(MERGE_SETTINGS_DEFAULTS.exportBlankCells).toBe("fill");
    expect(MERGE_SETTINGS_DEFAULTS.hardRuleMode).toBe("warn");
    expect(MERGE_SETTINGS_DEFAULTS.extraPermission).toBeNull();
  });
  it("one-sided changes default to their side; conflicts and first syncs ask", () => {
    expect(defaultPick(full(), "yosched-only")).toBe("yosched");
    expect(defaultPick(full(), "file-only")).toBe("file");
    expect(defaultPick(full(), "conflict")).toBe("ask");
    expect(defaultPick(full(), "first-sync")).toBe("ask");
  });
  it("the read caps default to the reader's own", () => {
    expect(readLimitsFrom(full())).toEqual(DEFAULT_READ_LIMITS);
  });
  it("header, date and sheet reading default to the export's own", () => {
    expect(matchSettingsFrom(full(), "DD/MM")).toEqual(defaultMatchSettings("DD/MM"));
  });
});

describe("parseMergeSettings", () => {
  it("accepts the defaults and a full custom set", () => {
    expect(parseMergeSettings(MERGE_SETTINGS_DEFAULTS)).toEqual({ ok: true, value: MERGE_SETTINGS_DEFAULTS });
    const custom = full({
      rangeRule: "days", rangeDays: 42, pickConflict: "file", pickFirstSync: "yosched", exportBlankCells: "leave",
      staffMatchKey: "name", dateHeaders: ["Date", "Day of month"], dayHeaders: ["Wkday"], dateFormats: ["DD/MM", "M/D"],
      dayColumn: "none", sheetNamePattern: "{MONTH} {YYYY}", headerSearchRows: 20, outputFormat: "original",
      fileNamePattern: "{original} ({date})", maxUploadMb: 20, maxUnzippedMb: 200, maxSheets: 24, maxRows: 500, maxCells: 100_000,
      historyDays: 730, fileDays: 7, hardRuleMode: "block", extraPermission: "settings:edit",
    });
    expect(parseMergeSettings(custom)).toEqual({ ok: true, value: custom });
  });
  it("trims header names and drops blanks and repeats", () => {
    const r = parseMergeSettings(full({ dateHeaders: [" Date ", "", "DATE", "Day"] }));
    expect(r.ok && r.value.dateHeaders).toEqual(["Date", "Day"]);
  });
  it.each([
    ["an unknown range rule", { rangeRule: "last-week" }],
    ["a pick that is not ask, yosched or file", { pickConflict: "newest" }],
    ["range days below 1", { rangeDays: 0 }],
    ["range days above the bound", { rangeDays: MERGE_BOUNDS.rangeDays[1] + 1 }],
    ["a fraction", { maxSheets: 2.5 }],
    ["a number as text", { maxRows: "500" }],
    ["an unknown date format", { dateFormats: ["YYYY-MM-DD"] }],
    ["an unknown output format", { outputFormat: "pdf" }],
    ["an unknown hard-rule mode", { hardRuleMode: "ignore" }],
    ["a permission that is not offered", { extraPermission: "users:edit" }],
    ["a sheet pattern without a month token", { sheetNamePattern: "Schedule {YYYY}" }],
    ["a file name pattern with a slash", { fileNamePattern: "a/{original}" }],
    ["a file name pattern without {original} or {date}", { fileNamePattern: "merged" }],
    ["a header list that is not a list", { dateHeaders: "Date" }],
    ["a cap above its bound", { maxUploadMb: MERGE_BOUNDS.maxUploadMb[1] + 1 }],
    ["an unzipped cap below the upload cap", { maxUploadMb: 20, maxUnzippedMb: 10 }],
  ])("refuses %s", (_what, over) => {
    const r = parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, ...over });
    expect(r.ok).toBe(false);
  });
  it("refuses a missing field and an unknown one (a whole set is saved, never a part)", () => {
    const { rangeDays: _drop, ...missing } = MERGE_SETTINGS_DEFAULTS;
    void _drop;
    expect(parseMergeSettings(missing).ok).toBe(false);
    expect(parseMergeSettings({ ...MERGE_SETTINGS_DEFAULTS, surprise: 1 }).ok).toBe(false);
    expect(parseMergeSettings(null).ok).toBe(false);
  });
  it("each error names the setting in words", () => {
    const r = parseMergeSettings(full({ maxSheets: 0 }));
    expect(r.ok === false && r.error).toMatch(/sheets/i);
  });
});

describe("mergeSettingsFromRow (reading what is stored)", () => {
  it("no row yet → the defaults", () => {
    expect(mergeSettingsFromRow(null)).toEqual(MERGE_SETTINGS_DEFAULTS);
  });
  it("a stored value that is no longer valid falls back to its default, field by field", () => {
    const s = mergeSettingsFromRow({ ...MERGE_SETTINGS_DEFAULTS, rangeRule: "gone", maxSheets: -1, dateFormats: ["MM-DD", "bogus"], pickConflict: "file" });
    expect(s.rangeRule).toBe(MERGE_SETTINGS_DEFAULTS.rangeRule);
    expect(s.maxSheets).toBe(MERGE_SETTINGS_DEFAULTS.maxSheets);
    expect(s.dateFormats).toEqual(["MM-DD"]);
    expect(s.pickConflict).toBe("file");
  });
});

describe("matchSettingsFrom", () => {
  it("the user's headers, formats and sheet pattern replace the export's own", () => {
    const m = matchSettingsFrom(full({ staffMatchKey: "name", dateHeaders: ["Day #"], dayHeaders: ["Wk"], dateFormats: ["M/D"], sheetNamePattern: "{MONTH}", headerSearchRows: 3 }), "MM-DD");
    expect(m).toEqual({ staffMatchKey: "name", dateHeaders: ["Day #"], dayHeaders: ["Wk"], dateColumnFormats: ["M/D"], sheetNamePattern: "{MONTH}", headerSearchRows: 3, nameSeparators: ",", askListNames: false });
  });
  it("no day column → no day headers are looked for", () => {
    expect(matchSettingsFrom(full({ dayColumn: "none", dayHeaders: ["Wk"] }), "MM-DD").dayHeaders).toEqual([]);
  });
});

describe("readLimitsFrom", () => {
  it("megabytes become bytes", () => {
    expect(readLimitsFrom(full({ maxUploadMb: 3, maxUnzippedMb: 30, maxSheets: 5, maxRows: 100, maxCells: 5000 }))).toEqual({
      maxBytes: 3 * 1024 * 1024, maxUnzippedBytes: 30 * 1024 * 1024, maxSheets: 5, maxRows: 100, maxCells: 5000,
    });
  });
});

describe("defaultMergeRange (stored as a rule, worked out on the day)", () => {
  const periods = [
    { startDate: "2026-11-15", endDate: "2026-11-28" },
    { startDate: "2026-11-29", endDate: "2026-12-12" },
    { startDate: "2026-12-13", endDate: "2026-12-26" },
  ];
  it("this month and next month, across a year end", () => {
    expect(defaultMergeRange(full({ rangeRule: "this-month" }), "2026-12-30", periods)).toEqual({ start: "2026-12-01", end: "2026-12-31" });
    expect(defaultMergeRange(full({ rangeRule: "next-month" }), "2026-12-30", periods)).toEqual({ start: "2027-01-01", end: "2027-01-31" });
    expect(defaultMergeRange(full({ rangeRule: "next-month" }), "2027-01-31", periods)).toEqual({ start: "2027-02-01", end: "2027-02-28" });
  });
  it("the next pay period is the first one starting after today", () => {
    expect(defaultMergeRange(full({ rangeRule: "next-pay-period" }), "2026-11-30", periods)).toEqual({ start: "2026-12-13", end: "2026-12-26" });
    expect(defaultMergeRange(full({ rangeRule: "next-pay-period" }), "2026-11-28", periods)).toEqual({ start: "2026-11-29", end: "2026-12-12" });
  });
  it("no later pay period → null (the screen says so), never a guess", () => {
    expect(defaultMergeRange(full({ rangeRule: "next-pay-period" }), "2026-12-20", periods)).toBeNull();
    expect(defaultMergeRange(full({ rangeRule: "next-pay-period" }), "2026-11-30", [])).toBeNull();
  });
  it("a number of days starts today", () => {
    expect(defaultMergeRange(full({ rangeRule: "days", rangeDays: 3 }), "2026-12-30", periods)).toEqual({ start: "2026-12-30", end: "2027-01-01" });
  });
});

describe("mergeFileName", () => {
  it("fills {original} (without its extension) and {date}", () => {
    expect(mergeFileName("{original} merged {date}", "MD schedule.xlsx", "2026-11-30")).toBe("MD schedule merged 2026-11-30");
    expect(mergeFileName("{date} {original}", "roster.v2.csv", "2026-11-30")).toBe("2026-11-30 roster.v2");
  });
  it("characters a file name can't hold in the original's name are replaced", () => {
    expect(mergeFileName("{original}", "a:b*c.xlsx", "2026-11-30")).toBe("a_b_c");
  });
});

describe("mayMerge (the Setting can only narrow who may merge)", () => {
  it("needs schedule editing in every case", () => {
    expect(mayMerge(["settings:edit"], full())).toBe(false);
    expect(mayMerge(["settings:edit"], full({ extraPermission: "settings:edit" }))).toBe(false);
    expect(mayMerge(["schedule:edit"], full())).toBe(true);
  });
  it("an extra permission is needed on top", () => {
    expect(mayMerge(["schedule:edit"], full({ extraPermission: "schedule:auto" }))).toBe(false);
    expect(mayMerge(["schedule:edit", "schedule:auto"], full({ extraPermission: "schedule:auto" }))).toBe(true);
  });
  it("only permissions that narrow are offered", () => {
    expect(MERGE_EXTRA_PERMISSIONS).not.toContain("schedule:edit");
    expect(MERGE_EXTRA_PERMISSIONS).not.toContain("schedule:view");
  });
});
