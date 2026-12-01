import { describe, it, expect } from "vitest";
import { matchScheduleFile, defaultMatchSettings, type MatchContext } from "../merge-file-match";
import { resolveInitials } from "../dedicated-column-entry";
import { parseAliases } from "../merge-layouts";
import { parseNames } from "../merge-review";
import { rememberAliasBodies, rememberedNameFor, isFileHeader } from "../merge-dialog-text";
import type { RawSheet } from "../merge-file-read";
import { computeReview, reviewKeyFor, type MergeData } from "../merge-review-run";
import { MERGE_SETTINGS_DEFAULTS, parseMergeSettings, mergeSettingsFromRow, matchSettingsFrom, columnHeadersFrom } from "../merge-settings";

// Card #628: the owner's OTHER column writes two people in one cell as "PN:CWr" (PN and CW). A
// Setting names the characters that sit between names, and the review lets the person say who a
// name it can't read is ("CWr" is CW), for this upload or remembered as that person's other name.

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
const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
  staff: STAFF,
  shiftTypes: ST,
  aggColumns: AGG,
  countColumns: [],
  settings: defaultMatchSettings("MM-DD" as never),
  layout: null,
  range: { start: "2027-01-01", end: "2027-01-31" },
  ...over,
});
// Card #640: list columns are asked about only with the setting on; these tests ask.
const withSeps = (seps: string) => ({ ...defaultMatchSettings("MM-DD" as never), nameSeparators: seps, askListNames: true });
const d = (iso: string) => ({ date: iso });
const sheet = (name: string, rows: [string, string, string][]): RawSheet => ({ name, rows: [["DATE", "ICU", "OTHER"], ...rows.map(([iso, a, b]) => [d(iso), a, b])] as RawSheet["rows"] });
const FILE = [sheet("JAN 2027", [["2027-01-04", "NH", "PN:CWr"], ["2027-01-05", "", "NH:CWr"]])];
const agg = (m: ReturnType<typeof matchScheduleFile>, k: string) => m.aggCells.get(k);

describe("resolveInitials: the characters between names", () => {
  const staff = STAFF.map((s) => ({ id: s.id, initials: s.initials }));
  it("without options it splits on spaces and commas only, as the grid always has", () => {
    expect(resolveInitials("PN, CW", staff).resolved.map((s) => s.id)).toEqual(["pn", "cw"]);
    expect(resolveInitials("PN:CW", staff).unknown).toEqual(["PN:CW"]);
  });
  it("splits on the configured characters too; spaces always split", () => {
    const r = resolveInitials("PN:CW NH", staff, { separators: ":" });
    expect(r.resolved.map((s) => s.id)).toEqual(["pn", "cw", "nh"]);
    expect(resolveInitials("PN,CW", staff, { separators: ":" }).unknown).toEqual(["PN,CW"]);
  });
  it("characters that mean something in a pattern are taken literally", () => {
    expect(resolveInitials("PN]CW", staff, { separators: "]" }).resolved.map((s) => s.id)).toEqual(["pn", "cw"]);
    expect(resolveInitials("PN^CW", staff, { separators: "^-" }).resolved.map((s) => s.id)).toEqual(["pn", "cw"]);
    expect(resolveInitials("PN\\CW", staff, { separators: "\\" }).resolved.map((s) => s.id)).toEqual(["pn", "cw"]);
  });
  it("a name not in the initials is asked of byText, after the initials", () => {
    const byText = (n: string) => (n === "CWR" ? { id: "cw", initials: "CW" } : undefined);
    const r = resolveInitials("PN:CWr", staff, { separators: ":", byText });
    expect(r.resolved.map((s) => s.id)).toEqual(["pn", "cw"]);
    expect(r.unknown).toEqual([]);
  });
});

describe("Settings: the characters between names in a list cell", () => {
  const body = (nameSeparators: unknown) => ({ ...MERGE_SETTINGS_DEFAULTS, nameSeparators });
  it("defaults to a comma (today's reading)", () => {
    expect(MERGE_SETTINGS_DEFAULTS.nameSeparators).toBe(",");
    expect(mergeSettingsFromRow(null).nameSeparators).toBe(",");
  });
  it("takes punctuation, dropping repeats", () => {
    const r = parseMergeSettings(body(",::/"));
    expect(r.ok && r.value.nameSeparators).toBe(",:/");
    expect(parseMergeSettings(body("")).ok).toBe(true);
  });
  it("refuses letters, digits, spaces, more than 8 characters, and non-text", () => {
    for (const bad of ["a", ":r", "1", ": ", "\t", ",:;/|+&-.", 5, null]) expect(parseMergeSettings(body(bad)).ok, String(bad)).toBe(false);
  });
  it("a stored value that is no longer valid falls back to the comma", () => {
    expect(mergeSettingsFromRow({ nameSeparators: "ab" }).nameSeparators).toBe(",");
  });
  it("reaches the matcher", () => {
    expect(matchSettingsFrom({ ...MERGE_SETTINGS_DEFAULTS, nameSeparators: ",:" }, "MM-DD" as never).nameSeparators).toBe(",:");
  });
});

describe("matchScheduleFile: two names in one list cell", () => {
  it("today: 'PN:CWr' is one name no one has", () => {
    const m = matchScheduleFile(FILE, ctx());
    expect(agg(m, "other|2027-01-04")).toMatchObject({ staffIds: [], unknown: ["PN:CWr"] });
  });
  it("with ':' configured, PN is read and CWr is left to pick", () => {
    const m = matchScheduleFile(FILE, ctx({ settings: withSeps(",:") }));
    expect(agg(m, "other|2027-01-04")).toMatchObject({ staffIds: ["pn"], unknown: ["CWr"] });
    expect(m.unknownNames).toEqual([
      { text: "CWr", normalized: "CWR", cells: [{ sheet: "JAN 2027", row: 1, col: 2 }, { sheet: "JAN 2027", row: 2, col: 2 }] },
    ]);
  });
  it("this upload's pick reads CWr as CW, any case", () => {
    const m = matchScheduleFile(FILE, ctx({ settings: withSeps(":"), names: { CWR: "cw" } }));
    expect(agg(m, "other|2027-01-04")).toMatchObject({ staffIds: ["pn", "cw"], unknown: [] });
    expect(agg(m, "other|2027-01-05")).toMatchObject({ staffIds: ["nh", "cw"], unknown: [] });
    expect(m.unknownNames).toEqual([]);
    expect(m.flags.filter((f) => f.code === "unknown-initials")).toHaveLength(0);
  });
  it("a remembered other name reads it too, in a dedicated column as well", () => {
    const staff = STAFF.map((s) => (s.id === "cw" ? { ...s, aliases: ["CWr"] } : s));
    const file = [sheet("JAN 2027", [["2027-01-04", "cwr", "PN:CWr"]])];
    const m = matchScheduleFile(file, ctx({ settings: withSeps(":"), staff }));
    expect(agg(m, "other|2027-01-04")?.staffIds).toEqual(["pn", "cw"]);
    expect(m.dedCells.get("icu|2027-01-04")?.staffIds).toEqual(["cw"]);
  });
  it("initials beat a pick, and a pick beats a remembered name", () => {
    const staff = STAFF.map((s) => (s.id === "nh" ? { ...s, aliases: ["CWr"] } : s));
    const m = matchScheduleFile(FILE, ctx({ settings: withSeps(":"), staff, names: { CWR: "cw", PN: "nh" } }));
    expect(agg(m, "other|2027-01-04")?.staffIds).toEqual(["pn", "cw"]);
  });
  it("a pick for someone no longer on staff is not used", () => {
    const m = matchScheduleFile(FILE, ctx({ settings: withSeps(":"), names: { CWR: "gone" } }));
    expect(agg(m, "other|2027-01-04")?.unknown).toEqual(["CWr"]);
  });
  it("a multi-word other name never matches a single name in a cell", () => {
    const staff = STAFF.map((s) => (s.id === "cw" ? { ...s, aliases: ["Cy W"] } : s));
    const m = matchScheduleFile([sheet("JAN 2027", [["2027-01-04", "", "Cy W"]])], ctx({ staff }));
    expect(agg(m, "other|2027-01-04")?.staffIds).toEqual([]);
  });
  it("copies on two sheets that differ still list each unknown name's cells", () => {
    const two = [sheet("JAN 2027", [["2027-01-04", "", "CWr"]]), sheet("JAN 2027 (2)", [["2027-01-04", "", "PN CWr"]])];
    const m = matchScheduleFile(two, ctx({ settings: withSeps(",") }));
    expect(m.unknownNames).toEqual([
      { text: "CWr", normalized: "CWR", cells: [{ sheet: "JAN 2027", row: 1, col: 2 }, { sheet: "JAN 2027 (2)", row: 1, col: 2 }] },
    ]);
  });
});

describe("parseNames: this upload's picks, bounded", () => {
  it("absent is absent; a good map is normalized", () => {
    expect(parseNames(undefined)).toBeUndefined();
    expect(parseNames({ " c w r ": "cw" })).toEqual({ "C W R": "cw" });
  });
  it("refuses malformed or oversized input", () => {
    expect(parseNames(null)).toBeNull();
    expect(parseNames([])).toBeNull();
    expect(parseNames({ "": "cw" })).toBeNull();
    expect(parseNames({ CWR: 5 })).toBeNull();
    expect(parseNames({ ["A".repeat(61)]: "cw" })).toBeNull();
    expect(parseNames({ CWR: "i".repeat(65) })).toBeNull();
    expect(parseNames(Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`N${i}`, "cw"])))).toBeNull();
  });
});

describe("other names never equal a column header (review #3753)", () => {
  const people = STAFF.map((s) => ({ id: s.id, initials: s.initials, name: s.name, aliases: s.aliases }));
  const headers = ["ICU", "OTHER", "DATE", "DAY"];
  it("refuses a dedicated column's code, a list column's label and the date header, any case or spacing", () => {
    for (const h of ["other", " Other ", "icu", "Date"]) {
      const r = parseAliases("cw", [h], people, headers);
      expect(r.ok, h).toBe(false);
      expect(!r.ok && r.error, h).toMatch(/is the name of a column in the file/);
    }
  });
  it("the headers in force: list and count labels (a blank count label is '#'), date and day headers", () => {
    const h = columnHeadersFrom(MERGE_SETTINGS_DEFAULTS, { dedicatedCodes: ["ICU"], aggLabels: ["OTHER"], countLabels: ["Total", ""] });
    for (const x of ["ICU", "OTHER", "Total", "#", "DATE", "DAY"]) expect(h, x).toContain(x);
    const set = columnHeadersFrom({ ...MERGE_SETTINGS_DEFAULTS, dateHeaders: ["Fecha"], dayHeaders: [] }, { dedicatedCodes: [], aggLabels: [], countLabels: [] });
    expect(set).toContain("Fecha");
    expect(set).not.toContain("DATE");
    expect(set).toContain("DAY");
    expect(parseAliases("cw", ["#"], people, h).ok).toBe(false);
    expect(parseAliases("cw", ["total"], people, h).ok).toBe(false);
  });
  it("a file with no day column reserves no day header, so 'Day' may be a person's other name (review #3759)", () => {
    const none = columnHeadersFrom({ ...MERGE_SETTINGS_DEFAULTS, dayColumn: "none" }, { dedicatedCodes: [], aggLabels: [], countLabels: [] });
    expect(none).toContain("DATE");
    expect(none).not.toContain("DAY");
    expect(parseAliases("cw", ["Day"], people, none)).toEqual({ ok: true, value: ["Day"] });
    const named = columnHeadersFrom({ ...MERGE_SETTINGS_DEFAULTS, dayColumn: "none", dayHeaders: ["Dia"] }, { dedicatedCodes: [], aggLabels: [], countLabels: [] });
    expect(named).not.toContain("Dia");
  });
  it("takes a name like CWr", () => {
    expect(parseAliases("cw", ["CWr"], people, headers)).toEqual({ ok: true, value: ["CWr"] });
  });
  it("a list column named later like someone's other name is ambiguous and not read", () => {
    const staff = STAFF.map((s) => (s.id === "cw" ? { ...s, aliases: ["OTHER"] } : s));
    const m = matchScheduleFile(FILE, ctx({ staff }));
    expect(m.aggCells.size).toBe(0);
    expect(m.sheets[0].columns.find((c) => c.header === "OTHER")?.target).toBeNull();
  });
});

describe("the window's names block", () => {
  it("names who a name is remembered for, any case or spacing", () => {
    expect(rememberedNameFor({ cw: ["C Wr"], pn: [] }, "C WR")).toBe("cw");
    expect(rememberedNameFor({ cw: ["CWr"] }, "PN")).toBeUndefined();
    expect(rememberedNameFor(undefined, "CWR")).toBeUndefined();
  });
  it("tells a name that is also a column header of the file", () => {
    const sheets = [{ headers: ["DATE", "ICU", " Other "] }];
    expect(isFileHeader(sheets, "OTHER")).toBe(true);
    expect(isFileHeader(sheets, "CWR")).toBe(false);
  });
});

describe("remembering: header and name picks for one person share one save", () => {
  it("one body per person with both", () => {
    const bodies = rememberAliasBodies([{ staffId: "cw", header: "Cy Wong" }, { staffId: "cw", header: "CWr" }], { cw: ["Old"] }, { cw: "CW" });
    expect(bodies).toEqual([{ staffId: "cw", aliases: ["Old", "Cy Wong", "CWr"], aliasesAtLoad: ["Old"] }]);
  });
});

// ------------------------------------------------------------------ the review

const pstaff = (id: string, initials: string) => ({ id, initials, employmentTypeId: "et1", isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } });
const snap = (over: { aliases?: { staffId: string; alias: string }[] } = {}) => ({
  prefs: null,
  staff: STAFF.map((s) => ({ id: s.id, initials: s.initials, name: s.name, isActive: true })),
  aliases: (over.aliases ?? []).map((x) => ({ ...x, normalized: x.alias.toUpperCase() })),
  shiftTypes: ST.map((s) => ({ ...s, isLeave: false })),
  aggColumns: AGG,
  countColumns: [],
  layouts: [],
  baselines: [],
  file: null,
  cells: [],
  auto: { staff: [], shiftTypes: [], payPeriods: [], holidays: [], staffOverrides: [], schedulingPreferences: {}, followRules: [], scheduleRequests: [], staffingRequirements: [], requiredFollowers: [] },
  caps: { capOf: () => null, dayFull: () => null },
  printStaff: STAFF.map((s) => pstaff(s.id, s.initials)),
  printRules: [],
  printAggs: [],
  codeAliases: [],
}) as unknown as MergeData;
const SEP = { ...MERGE_SETTINGS_DEFAULTS, nameSeparators: ",:", askListNames: true };
const args = (over: Record<string, unknown> = {}) => ({ fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start: "2027-01-04", end: "2027-01-05" }, fileId: null, settings: SEP, ...over });
// Only OTHER changes between these reviews: the ICU column is the same in each.
const review = (a: Record<string, unknown> = {}, s = snap(), file = FILE) => {
  const r = computeReview(args(a) as never, file, "h", s, { defaults: true });
  if (!r.ok) throw new Error(r.error);
  return r;
};

describe("the review: names YoSched could not read", () => {
  it("lists each name once with its cells", () => {
    expect(review().review.unknownNames).toEqual([{ text: "CWr", normalized: "CWR", cells: [{ sheet: "JAN 2027", row: 1, col: 2 }, { sheet: "JAN 2027", row: 2, col: 2 }] }]);
  });
  it("a pick clears it", () => {
    expect(review({ names: { CWR: "cw" } }).review.unknownNames).toEqual([]);
  });
  it("a pick for someone no longer on staff is refused (400)", () => {
    const r = computeReview(args({ names: { CWR: "gone" } }) as never, FILE, "h", snap(), { defaults: true });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.status).toBe(400);
  });
});

describe("the review key: a change to the list (OTHER) cells alone changes it (review #3753)", () => {
  const base = review().importKey;
  it("the separators", () => {
    expect(review({ settings: { ...MERGE_SETTINGS_DEFAULTS, nameSeparators: "," } }).importKey).not.toBe(base);
  });
  it("a pick for this upload", () => {
    expect(review({ names: { CWR: "cw" } }).importKey).not.toBe(base);
  });
  it("a remembered other name", () => {
    expect(review({}, snap({ aliases: [{ staffId: "cw", alias: "CWr" }] })).importKey).not.toBe(base);
  });
  it("is the same for the same reading", () => {
    expect(review().importKey).toBe(base);
  });
  it("hashes list cells: blank, nobody and who they name", () => {
    const m = (text: string, staffIds: string[]) => ({ sheets: [], staffCells: new Map(), dedCells: new Map(), aggCells: new Map([["other|2027-01-04", { staffIds, unknown: [], text, at: [] }]]) }) as never;
    expect(reviewKeyFor("k", m("", []))).not.toBe(reviewKeyFor("k", m("X", [])));
    expect(reviewKeyFor("k", m("PN", ["pn"]))).not.toBe(reviewKeyFor("k", m("CW", ["cw"])));
    expect(reviewKeyFor("k", m("PN", ["pn"]))).not.toBe(reviewKeyFor("k", { sheets: [], staffCells: new Map(), dedCells: new Map() } as never));
  });
});
