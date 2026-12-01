import { describe, it, expect } from "vitest";
import { matchScheduleFile, defaultMatchSettings, type MatchContext } from "../merge-file-match";
import { parseCodeAliases } from "../merge-layouts";
import { parseCodes } from "../merge-review";
import { rememberCodeBodies, rememberedCodeFor } from "../merge-dialog-text";
import type { RawSheet } from "../merge-file-read";
import { computeReview, reviewKeyFor, type MergeData } from "../merge-review-run";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";

// Card #629 slice 2: a shift code the file uses that YoSched doesn't know ("PREOP" for PRE). The
// person picks what it means for this upload, and may remember it as another name for that shift.

const ST = [
  { id: "pre", code: "PRE", dedicatedColumn: false, isOffShift: false },
  { id: "or", code: "OR", dedicatedColumn: false, isOffShift: false },
  { id: "x", code: "X", dedicatedColumn: false, isOffShift: true },
];
const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
  staff: [{ id: "a", initials: "AA", name: "Ann", aliases: [] }, { id: "b", initials: "BB", name: "Bo", aliases: [] }],
  shiftTypes: ST,
  aggColumns: [],
  countColumns: [],
  settings: defaultMatchSettings("MM-DD" as never),
  layout: null,
  range: { start: "2027-01-01", end: "2027-01-31" },
  ...over,
});
const d = (iso: string) => ({ date: iso });
const sheet = (name: string, cells: [string, string, string][]): RawSheet => ({ name, rows: [["DATE", "AA", "BB"], ...cells.map(([iso, a, b]) => [d(iso), a, b])] as RawSheet["rows"] });
const cell = (m: ReturnType<typeof matchScheduleFile>, k: string) => m.staffCells.get(k)?.value;

describe("matchScheduleFile: what a shift code in a staff cell means", () => {
  const file = [sheet("JAN 2027", [["2027-01-04", "PREOP", "preop"], ["2027-01-05", "OR", "Pre-op"]])];
  it("unknown text stays unknown and is grouped by its text, with every cell", () => {
    const m = matchScheduleFile(file, ctx());
    expect(cell(m, "a|2027-01-04")).toEqual({ kind: "unknown-code", text: "PREOP" });
    expect(m.unknownCodes).toEqual([
      { text: "Pre-op", normalized: "PRE-OP", cells: [{ sheet: "JAN 2027", row: 2, col: 2 }] },
      { text: "PREOP", normalized: "PREOP", cells: [{ sheet: "JAN 2027", row: 1, col: 1 }, { sheet: "JAN 2027", row: 1, col: 2 }] },
    ]);
  });
  it("this upload's choice reads it as that shift, any case", () => {
    const m = matchScheduleFile(file, ctx({ codes: { PREOP: "pre" } }));
    expect(cell(m, "a|2027-01-04")).toEqual({ kind: "code", shiftTypeId: "pre", text: "PREOP" });
    expect(cell(m, "b|2027-01-04")).toEqual({ kind: "code", shiftTypeId: "pre", text: "preop" });
    expect(m.unknownCodes.map((u) => u.normalized)).toEqual(["PRE-OP"]);
    expect(m.flags.filter((f) => f.code === "unknown-code")).toHaveLength(1);
  });
  it("a remembered other name reads it too", () => {
    const m = matchScheduleFile(file, ctx({ shiftTypes: ST.map((s) => (s.id === "pre" ? { ...s, aliases: ["Preop"] } : s)) }));
    expect(cell(m, "b|2027-01-04")).toEqual({ kind: "code", shiftTypeId: "pre", text: "preop" });
  });
  it("a choice for a shift that no longer exists is not used", () => {
    const m = matchScheduleFile(file, ctx({ codes: { PREOP: "gone" } }));
    expect(cell(m, "a|2027-01-04")?.kind).toBe("unknown-code");
  });
  it("a real code always wins over a choice or another name", () => {
    const m = matchScheduleFile(file, ctx({ codes: { OR: "pre" }, shiftTypes: ST.map((s) => (s.id === "pre" ? { ...s, aliases: ["OR"] } : s)) }));
    expect(cell(m, "a|2027-01-05")).toEqual({ kind: "code", shiftTypeId: "or", text: "OR" });
  });
  it("this upload's choice beats a remembered name", () => {
    const m = matchScheduleFile(file, ctx({ codes: { PREOP: "or" }, shiftTypes: ST.map((s) => (s.id === "pre" ? { ...s, aliases: ["PREOP"] } : s)) }));
    expect(cell(m, "a|2027-01-04")).toEqual({ kind: "code", shiftTypeId: "or", text: "PREOP" });
  });
  it("two codes that differ only by case are never guessed", () => {
    const two = [...ST, { id: "pre2", code: "pre", dedicatedColumn: false, isOffShift: false }];
    const m = matchScheduleFile([sheet("JAN 2027", [["2027-01-04", "Pre", ""]])], ctx({ shiftTypes: two }));
    expect(cell(m, "a|2027-01-04")?.kind).toBe("unknown-code");
  });
  it("copies on two sheets that differ still list each unknown cell (review #3726)", () => {
    const m = matchScheduleFile([
      sheet("JAN 2027", [["2027-01-04", "PREOP", ""]]),
      sheet("JAN 2027 (2)", [["2027-01-04", "PREOPX", ""]]),
    ], ctx());
    expect(m.staffCells.get("a|2027-01-04")?.differs).toBeDefined();
    expect(m.unknownCodes.map((u) => [u.normalized, u.cells.map((c) => c.sheet)])).toEqual([["PREOP", ["JAN 2027"]], ["PREOPX", ["JAN 2027 (2)"]]]);
  });
});

describe("parseCodes: this upload's choices, as posted", () => {
  it("normalizes each text and keeps the shift id", () => {
    expect(parseCodes({ " pre  op ": "pre" })).toEqual({ "PRE OP": "pre" });
    expect(parseCodes(undefined)).toBeUndefined();
  });
  it("refuses anything malformed or too large", () => {
    expect(parseCodes([])).toBeNull();
    expect(parseCodes({ PREOP: 3 })).toBeNull();
    expect(parseCodes({ "": "pre" })).toBeNull();
    expect(parseCodes({ ["x".repeat(61)]: "pre" })).toBeNull();
    expect(parseCodes({ PREOP: "x".repeat(65) })).toBeNull();
    expect(parseCodes(Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`c${i}`, "pre"])))).toBeNull();
  });
});

describe("parseCodeAliases: a shift type's other names", () => {
  const types = [{ id: "pre", code: "PRE", aliases: [] as string[] }, { id: "or", code: "OR", aliases: ["Theatre"] }];
  it("keeps trimmed names, without repeats", () => {
    expect(parseCodeAliases("pre", ["Preop", " preop ", "Pre-op"], types)).toEqual({ ok: true, value: ["Preop", "Pre-op"] });
  });
  it("refuses a real code, any case", () => {
    const r = parseCodeAliases("pre", ["or"], types);
    expect(r.ok).toBe(false);
  });
  it("refuses another shift's other name", () => {
    const r = parseCodeAliases("pre", ["THEATRE"], types);
    expect(!r.ok && r.error).toMatch(/OR/);
  });
  it("refuses a shift that no longer exists, a non-list and too many", () => {
    expect(parseCodeAliases("gone", ["A"], types).ok).toBe(false);
    expect(parseCodeAliases("pre", "A" as never, types).ok).toBe(false);
    expect(parseCodeAliases("pre", Array.from({ length: 51 }, (_, i) => `a${i}`), types).ok).toBe(false);
    expect(parseCodeAliases("pre", ["x".repeat(61)], types).ok).toBe(false);
  });
});

describe("rememberCodeBodies: one save per shift type", () => {
  it("groups texts by shift, starting from the list the review loaded", () => {
    const b = rememberCodeBodies({ pre: ["Preop"] }, [["PRE-OP", "pre"], ["PREOP2", "pre"], ["THEATRE", "or"]], { pre: "PRE", or: "OR" });
    expect(b).toEqual([
      { shiftTypeId: "pre", aliases: ["Preop", "PRE-OP", "PREOP2"], aliasesAtLoad: ["Preop"] },
      { shiftTypeId: "or", aliases: ["THEATRE"], aliasesAtLoad: [] },
    ]);
  });
  it("skips a text already remembered, or the shift's own code", () => {
    expect(rememberCodeBodies({ pre: ["Preop"] }, [["PREOP", "pre"], ["pre", "pre"]], { pre: "PRE" })).toEqual([]);
  });
});

describe("rememberedCodeFor: what a remembered text already means (review #3737)", () => {
  it("finds the shift a text is remembered for, however it is written", () => {
    expect(rememberedCodeFor({ pre: ["Pre-op", "Preop"], or: ["Theatre"] }, "PREOP")).toBe("pre");
    expect(rememberedCodeFor({ pre: ["Pre  op"] }, "PRE OP")).toBe("pre");
  });
  it("is undefined for a text nobody remembered", () => {
    expect(rememberedCodeFor({ pre: ["Preop"] }, "THEATRE")).toBeUndefined();
    expect(rememberedCodeFor(undefined, "PREOP")).toBeUndefined();
  });
});

// ------------------------------------------------------------------ the review

const pstaff = (id: string, initials: string) => ({ id, initials, employmentTypeId: "et1", isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } });
const snap = (over: { codeAliases?: { shiftTypeId: string; alias: string }[]; shiftTypes?: { id: string; code: string }[]; aliases?: { staffId: string; alias: string }[] } = {}) => ({
  prefs: null,
  staff: [{ id: "a", initials: "AA", name: "Ann", isActive: true }, { id: "b", initials: "BB", name: "Bo", isActive: true }],
  aliases: (over.aliases ?? []).map((x) => ({ ...x, normalized: x.alias.toUpperCase() })),
  shiftTypes: (over.shiftTypes ?? [{ id: "pre", code: "PRE" }, { id: "or", code: "OR" }]).map((s) => ({ ...s, dedicatedColumn: false, isOffShift: false, isLeave: false })),
  aggColumns: [],
  countColumns: [],
  layouts: [],
  baselines: [],
  file: null,
  cells: [],
  auto: { staff: [], shiftTypes: [], payPeriods: [], holidays: [], staffOverrides: [], schedulingPreferences: {}, followRules: [], scheduleRequests: [], staffingRequirements: [], requiredFollowers: [] },
  caps: { capOf: () => null, dayFull: () => null },
  printStaff: [pstaff("a", "AA"), pstaff("b", "BB")],
  printRules: [],
  printAggs: [],
  codeAliases: over.codeAliases ?? [],
}) as unknown as MergeData;
const args = (over: Record<string, unknown> = {}) => ({ fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start: "2027-01-04", end: "2027-01-05" }, fileId: null, settings: MERGE_SETTINGS_DEFAULTS, ...over });
const FILE = [sheet("JAN 2027", [["2027-01-04", "PREOP", "OR"], ["2027-01-05", "preop", ""]])];
const review = (a: Record<string, unknown> = {}, s = snap(), file = FILE) => {
  const r = computeReview(args(a) as never, file, "h", s, { defaults: true });
  if (!r.ok) throw new Error(r.error);
  return r;
};

describe("the review: codes YoSched could not read", () => {
  it("lists each text once, with its cells, and hands the window each shift's other codes", () => {
    const r = review({}, snap({ codeAliases: [{ shiftTypeId: "or", alias: "Theatre" }, { shiftTypeId: "gone", alias: "Old" }] }));
    expect(r.review.unknownCodes).toEqual([{ text: "PREOP", normalized: "PREOP", cells: [{ sheet: "JAN 2027", row: 1, col: 1 }, { sheet: "JAN 2027", row: 2, col: 1 }] }]);
    expect(r.review.codeAliases).toEqual({ or: ["Theatre"] });
    expect(r.rows.filter((x) => x.staffId === "a")).toEqual([]);
  });
  it("a code chosen for this upload turns the skipped cells into rows to pick", () => {
    const r = review({ codes: { PREOP: "pre" } });
    expect(r.review.unknownCodes).toEqual([]);
    expect(r.rows.filter((x) => x.staffId === "a").map((x) => [x.date, x.file])).toEqual([["2027-01-04", { kind: "shift", shiftTypeId: "pre" }], ["2027-01-05", { kind: "shift", shiftTypeId: "pre" }]]);
  });
  it("a remembered other code does the same with nothing chosen", () => {
    const r = review({}, snap({ codeAliases: [{ shiftTypeId: "pre", alias: "Preop" }] }));
    expect(r.rows.filter((x) => x.staffId === "a")).toHaveLength(2);
  });
  it("a code chosen for a shift that no longer exists is refused (400)", () => {
    const r = computeReview(args({ codes: { PREOP: "gone" } }) as never, FILE, "h", snap(), { defaults: true });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.status).toBe(400);
  });
});

describe("the review key: anything that changes what the file says changes it (review #3726)", () => {
  const base = review().importKey;
  it("is the same for the same file, Settings and lookups", () => {
    expect(review().importKey).toBe(base);
    expect(base).toMatch(/^v2:[0-9a-f]{64}$/);
  });
  it("changes when another code is remembered, or chosen for this upload", () => {
    expect(review({}, snap({ codeAliases: [{ shiftTypeId: "pre", alias: "PREOP" }] })).importKey).not.toBe(base);
    expect(review({ codes: { PREOP: "pre" } }).importKey).not.toBe(base);
  });
  it("changes when a shift type is renamed to the file's text (same id)", () => {
    expect(review({}, snap({ shiftTypes: [{ id: "pre", code: "PREOP" }, { id: "or", code: "OR" }] })).importKey).not.toBe(base);
  });
  it("changes when the columns are read another way (a chosen mapping, a person's other name)", () => {
    expect(review({ columns: { AA: { kind: "staff", staffId: "b" }, BB: { kind: "staff", staffId: "a" } } }).importKey).not.toBe(base);
    const named = [{ name: "JAN 2027", rows: [["DATE", "AA", "Bo2"], [{ date: "2027-01-04" }, "OR", "OR"]] }] as RawSheet[];
    expect(review({}, snap({ aliases: [{ staffId: "b", alias: "Bo2" }] }), named).importKey).not.toBe(review({}, snap(), named).importKey);
  });
  it("tells a blank dedicated cell from one that says nobody (review #3737)", () => {
    const m = (text: string) => ({ sheets: [], staffCells: new Map(), dedCells: new Map([["icu|2027-01-04", { staffIds: [], unknown: [], text, at: [] }]]) }) as never;
    expect(reviewKeyFor("k", m(""))).not.toBe(reviewKeyFor("k", m("X")));
    expect(reviewKeyFor("k", m(" "))).toBe(reviewKeyFor("k", m("")));
    expect(reviewKeyFor("k", m("X"))).toBe(reviewKeyFor("k", m("x")));
  });
  it("changes when the columns a merge imports change", () => {
    expect(review({ settings: { ...MERGE_SETTINGS_DEFAULTS, importStaffColumns: false } }).importKey).not.toBe(base);
  });
});
