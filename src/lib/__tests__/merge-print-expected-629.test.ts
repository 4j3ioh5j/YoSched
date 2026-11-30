import { describe, it, expect } from "vitest";
import { matchScheduleFile, defaultMatchSettings, type MatchContext } from "../merge-file-match";
import { computeReview, reviewExpectedFor, type MergeData } from "../merge-review-run";
import { originalWrites } from "../merge-original";
import { printedStaffIdsForMonth } from "../print-month-model";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";
import { rememberAliasBodies } from "../merge-dialog-text";
import { input, NOW } from "./fixtures/export-input";
import type { RawSheet } from "../merge-file-read";

// Card #629 slice 1 (the owner, 2026-11-30): "the files we're merging with are equivalent to the
// Print Column view. they are not expected to have every column available in the raw yosched view."
// So "no column of their own" means: print gives this person a column that month, and the file has
// none. And a header the owner matches to a person can be remembered as that person's other name.

const agg = (over: Record<string, unknown>) => ({ id: "g", label: "G", enabled: true, isOther: false, suppressMembers: true, employmentTypeIds: [], minFtePercentage: null, maxFtePercentage: null, conditions: [], conditionScope: "day", criteria: null, criteriaBase: null, ...over });

describe("printedStaffIdsForMonth: who print gives a column of their own", () => {
  it("with no print rules: everyone print shows that month (a past month: who worked it)", () => {
    // January 2026 is past at NOW: a and c worked it; b had only an off day.
    expect([...printedStaffIdsForMonth(input(), 2026, 0, NOW)].sort()).toEqual(["a", "c"]);
  });
  it("a rule that shows only full-timers hides the part-timer", () => {
    const i = input({ printColumnRules: [{ enabled: true, mode: "include", employmentTypeIds: ["ft"], minFtePercentage: null, maxFtePercentage: null, conditions: [] }] as never });
    expect([...printedStaffIdsForMonth(i, 2026, 0, NOW)].sort()).toEqual(["a"]);
  });
  it("a list column that takes its members' own columns away hides them", () => {
    const i = input({ printAggregateColumns: [agg({ employmentTypeIds: ["pt"] })] as never });
    expect([...printedStaffIdsForMonth(i, 2026, 0, NOW)].sort()).toEqual(["a"]);
  });
  it("a current or future month: the active roster (the inactive part-timer is not printed)", () => {
    expect([...printedStaffIdsForMonth(input(), 2026, 11, NOW)].sort()).toEqual(["a", "b"]);
  });
});

const STAFF = [
  { id: "a", initials: "AA", name: "Ann", aliases: [] as string[] },
  { id: "b", initials: "BB", name: "Bo", aliases: [] as string[] },
  { id: "c", initials: "CC", name: "Cy", aliases: [] as string[] },
];
const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
  staff: STAFF,
  shiftTypes: [{ id: "or", code: "OR", dedicatedColumn: false, isOffShift: false }],
  aggColumns: [],
  countColumns: [],
  settings: defaultMatchSettings("MM-DD" as never),
  layout: null,
  range: { start: "2027-01-01", end: "2027-01-31" },
  ...over,
});
const d = (iso: string) => ({ date: iso });
const one = (name: string): RawSheet[] => [{ name, rows: [["DATE", "AA"], [d("2027-01-04"), "OR"]] as RawSheet["rows"] }];

describe("matchScheduleFile: the sheet's month decides who needs a column", () => {
  it("a known month uses print's set: a hidden person is not flagged, a printed one is", () => {
    const m = matchScheduleFile(one("JAN 2027"), ctx({ expectedFor: (y, mo) => (y === 2027 && mo === 0 ? new Set(["a", "c"]) : null) }));
    expect(m.staffWithoutColumn).toEqual([{ sheet: "JAN 2027", staffIds: ["c"] }]);
    expect(m.flags.filter((f) => f.code === "staff-no-column").map((f) => f.message)).toEqual(['"JAN 2027" has no column for CC.']);
  });
  it("an unknown month falls back to `expected`", () => {
    const sheets: RawSheet[] = [{ name: "Sheet1", rows: [["DATE", "AA"]] as RawSheet["rows"] }];
    const m = matchScheduleFile(sheets, ctx({ staff: STAFF.map((s) => ({ ...s, expected: s.id !== "b" })), expectedFor: () => new Set(["a"]) }));
    expect(m.staffWithoutColumn).toEqual([{ sheet: "Sheet1", staffIds: ["c"] }]);
  });
  it("a null answer falls back to `expected`", () => {
    const m = matchScheduleFile(one("JAN 2027"), ctx({ staff: STAFF.map((s) => ({ ...s, expected: s.id !== "c" })), expectedFor: () => null }));
    expect(m.staffWithoutColumn).toEqual([{ sheet: "JAN 2027", staffIds: ["b"] }]);
  });
  it("someone print shows but the file names only in a list is still not 'without a column'", () => {
    const sheets: RawSheet[] = [{ name: "JAN 2027", rows: [["DATE", "AA", "CARD"], [d("2027-01-04"), "OR", "CC"]] as RawSheet["rows"] }];
    const m = matchScheduleFile(sheets, ctx({
      shiftTypes: [{ id: "or", code: "OR", dedicatedColumn: false, isOffShift: false }, { id: "card", code: "CARD", dedicatedColumn: true, isOffShift: false }],
      expectedFor: () => new Set(["a", "c"]),
    }));
    expect(m.staffWithoutColumn).toEqual([]);
  });
});

// ------------------------------------------------------------------ the review

const pstaff = (id: string, initials: string, et: string) => ({ id, initials, employmentTypeId: et, isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } });
const snap = (aliases: { staffId: string; alias: string }[] = []) => ({
  prefs: null,
  staff: [{ id: "a", initials: "AA", name: "Ann", isActive: true }, { id: "b", initials: "BB", name: "Bo", isActive: true }, { id: "c", initials: "CC", name: "Cy", isActive: true }],
  aliases: aliases.map((x) => ({ ...x, normalized: x.alias.toUpperCase() })),
  shiftTypes: [{ id: "or", code: "OR", dedicatedColumn: false, isOffShift: false, isLeave: false }],
  aggColumns: [{ id: "agg1", label: "OTHER" }],
  countColumns: [],
  layouts: [],
  baselines: [],
  file: null,
  cells: [],
  auto: { staff: [], shiftTypes: [], payPeriods: [], holidays: [], staffOverrides: [], schedulingPreferences: {}, followRules: [], scheduleRequests: [], staffingRequirements: [], requiredFollowers: [] },
  caps: { capOf: () => null, dayFull: () => null },
  // b is a part-timer (et2): print shows only et1, so b prints only in OTHER.
  printStaff: [pstaff("a", "AA", "et1"), pstaff("b", "BB", "et2"), pstaff("c", "CC", "et1")],
  printRules: [{ enabled: true, mode: "include", employmentTypeIds: ["et1"], minFtePercentage: null, maxFtePercentage: null, conditions: [] }],
  printAggs: [agg({ id: "agg1", label: "OTHER", isOther: true })],
}) as unknown as MergeData;
const args = (over: Record<string, unknown> = {}) => ({ fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start: "2027-01-04", end: "2027-01-04" }, fileId: null, settings: MERGE_SETTINGS_DEFAULTS, ...over });

describe("the review", () => {
  it("someone print shows only in a list is not 'without a column'; someone print shows is", () => {
    const r = computeReview(args(), one("JAN 2027"), "h", snap(), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.staffWithoutColumn).toEqual([{ sheet: "JAN 2027", staffIds: ["c"] }]);
  });
  it("a month the review did not load whole is not judged by print (null)", () => {
    const f = reviewExpectedFor(snap(), { start: "2027-01-01", end: "2027-02-01" }, new Date("2026-11-30T12:00:00Z"));
    expect(f(2027, 0)).not.toBeNull();
    expect(f(2027, 2)).toBeNull();
  });
  it("hands the window each person's other names and whether it may save them", () => {
    const r = computeReview(args({ mayRemember: true }), one("JAN 2027"), "h", snap([{ staffId: "c", alias: "Cy W" }]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.staffAliases).toEqual({ c: ["Cy W"] });
    expect(r.review.mayRemember).toBe(true);
    const r2 = computeReview(args(), one("JAN 2027"), "h", snap(), { defaults: true });
    if (!r2.ok) throw new Error(r2.error);
    expect(r2.review.mayRemember).toBe(false);
  });
  it("a remembered name matches the header with no layout", () => {
    const sheets: RawSheet[] = [{ name: "JAN 2027", rows: [["DATE", "AA", "CCa"], [d("2027-01-04"), "OR", "OR"]] as RawSheet["rows"] }];
    const r = computeReview(args(), sheets, "h", snap([{ staffId: "c", alias: "CCa" }]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.unmatched).toEqual([]);
    expect(r.review.staffWithoutColumn).toEqual([]);
  });
});

describe("rememberAliasBodies: one save per person", () => {
  const initials = { a: "AA", c: "CC" } as Record<string, string>;
  it("two headers for one person are one save, naming the list the page loaded", () => {
    expect(rememberAliasBodies([{ staffId: "c", header: "CCa" }, { staffId: "c", header: "Cy W2" }], { c: ["Cy W"] }, initials)).toEqual([
      { staffId: "c", aliases: ["Cy W", "CCa", "Cy W2"], aliasesAtLoad: ["Cy W"] },
    ]);
  });
  it("one save for each person", () => {
    expect(rememberAliasBodies([{ staffId: "a", header: "AAx" }, { staffId: "c", header: "CCa" }], {}, initials)).toEqual([
      { staffId: "a", aliases: ["AAx"], aliasesAtLoad: [] },
      { staffId: "c", aliases: ["CCa"], aliasesAtLoad: [] },
    ]);
  });
  it("a header that is already a name for them, or is their initials, is not saved again", () => {
    expect(rememberAliasBodies([{ staffId: "c", header: " cy w " }, { staffId: "c", header: "cc" }], { c: ["Cy W"] }, initials)).toEqual([]);
  });
});

// ------------------------------------------------------------------ review #3695: the full roster

describe("'X' as nobody checks everyone's initials, not just who is printed", () => {
  const R = { start: "2026-01-01", end: "2026-01-31" };
  it("an inactive person whose initials are 'X' is that person in the merged file too", () => {
    const staff = [{ id: "a", initials: "AA", name: "A", aliases: [] }, { id: "xx", initials: "X", name: "Xi", aliases: [] }];
    const mctx: MatchContext = {
      staff,
      shiftTypes: input().shiftTypes.map((s) => ({ id: s.id, code: s.code, dedicatedColumn: !!s.dedicatedColumn, isOffShift: s.isOffShift })),
      aggColumns: [], countColumns: [], settings: defaultMatchSettings("MM-DD" as never), layout: null, range: R,
    };
    const read = { ok: true as const, kind: "csv" as const, sheets: [{ name: "MD", rows: [["DATE", "AA", "ICU"], ["2026-01-03", "CALL", "X"]] as RawSheet["rows"] }] } as never;
    const match = matchScheduleFile((read as { sheets: RawSheet[] }).sheets, mctx);
    expect(match.dedCells.get("icu|2026-01-03")?.staffIds).toEqual(["xx"]);
    // The export roster (input().staff) has no "X"; the full list does. YoSched has nobody on ICU
    // that day, so the file's "X" (a person) is cleared to match.
    const w = originalWrites({ read, match, input: input(), range: R, settings: { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" as const }, now: NOW, allInitials: staff.map((s) => s.initials) });
    expect(w.filter((x) => x.col === 2).map((x) => x.value)).toEqual([{ kind: "empty" }]);
  });
});
