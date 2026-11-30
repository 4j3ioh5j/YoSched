import { describe, it, expect } from "vitest";
import { matchScheduleFile, defaultMatchSettings, type MatchContext } from "../merge-file-match";
import { computeReview, type MergeData } from "../merge-review-run";
import { originalWrites } from "../merge-original";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";
import { listsOnlyText } from "../merge-dialog-text";
import { input, NOW } from "./fixtures/export-input";
import type { RawSheet } from "../merge-file-read";

// Card #627: the owner's 2027 MD file, written by a person rather than by YoSched. The review must
// read "X" in a dedicated or list column as "nobody", stay quiet about a footer row under the dates,
// not call someone "without a column" when the file names them in CARD/ICU/OTHER, and let an
// unknown header be matched to a count or list column. Card #627 (the owner, 2026-11-30): list and
// count columns are worked out by YoSched; they are shown when they differ but never written into
// the merged file.

const STAFF = [
  { id: "a", initials: "AA", name: "Ann", aliases: [] as string[] },
  { id: "b", initials: "BB", name: "Bo", aliases: [] as string[] },
  { id: "c", initials: "CW", name: "Cy", aliases: [] as string[] },
  { id: "j", initials: "JM", name: "Jo", aliases: [] as string[] },
];
const SHIFTS = [
  { id: "or", code: "OR", dedicatedColumn: false, isOffShift: false },
  { id: "x", code: "X", dedicatedColumn: false, isOffShift: true },
  { id: "card", code: "CARD", dedicatedColumn: true, isOffShift: false },
];
const RANGE = { start: "2027-01-01", end: "2027-01-31" };
const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
  staff: STAFF,
  shiftTypes: SHIFTS,
  aggColumns: [{ id: "other", label: "OTHER" }],
  countColumns: [{ id: "n", label: "OR" }],
  settings: defaultMatchSettings("MM-DD" as never),
  layout: null,
  range: RANGE,
  ...over,
});
const d = (iso: string) => ({ date: iso });
const sheet = (name: string, body: unknown[][], head = ["DATE", "AA", "BB", "CARD", "OTHER"]): RawSheet => ({ name, rows: [head, ...body] as RawSheet["rows"] });

describe("an off code in a dedicated or list column means nobody", () => {
  it("'X' in CARD and OTHER: an empty list, no flag", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "X", "X"]])], ctx());
    expect(m.flags.filter((f) => f.code === "unknown-initials")).toEqual([]);
    expect(m.dedCells.get("card|2027-01-04")).toMatchObject({ staffIds: [], unknown: [], text: "X" });
    expect(m.aggCells.get("other|2027-01-04")).toMatchObject({ staffIds: [], unknown: [], text: "X" });
  });
  it("in any case and with spaces around it", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", " x ", ""]])], ctx());
    expect(m.flags.filter((f) => f.code === "unknown-initials")).toEqual([]);
  });
  it("someone whose initials are the off code is that person, not nobody", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "X", ""]])], ctx({ staff: [...STAFF, { id: "xx", initials: "X", name: "Xi", aliases: [] }] }));
    expect(m.dedCells.get("card|2027-01-04")?.staffIds).toEqual(["xx"]);
  });
  it("a working code is still no one's initials", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "OR", ""]])], ctx());
    expect(m.flags.filter((f) => f.code === "unknown-initials")).toHaveLength(1);
  });
  it("an off code next to initials is not nobody (it stays unknown)", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "AA X", ""]])], ctx());
    expect(m.dedCells.get("card|2027-01-04")).toMatchObject({ staffIds: ["a"], unknown: ["X"] });
  });
  it("without isOffShift on the shift types (an old caller), 'X' stays unknown", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "X", ""]])], ctx({ shiftTypes: SHIFTS.map(({ isOffShift: _o, ...s }) => s) }));
    expect(m.flags.filter((f) => f.code === "unknown-initials")).toHaveLength(1);
  });
});

describe("blank (no information) and 'X' (nobody) are different copies of a date", () => {
  // Two sheets both holding Jan 4. A blank cell and "X" disagree; the date is flagged and not merged,
  // whichever sheet comes first.
  const one = sheet("A", [[d("2027-01-04"), "OR", "OR", "", ""]]);
  const two = sheet("B", [[d("2027-01-04"), "OR", "OR", "X", ""]]);
  for (const [name, order] of [["blank first", [one, two]], ["X first", [two, one]]] as const) {
    it(`${name}: flagged as differing, the cell is marked`, () => {
      const m = matchScheduleFile(order, ctx());
      expect(m.flags.filter((f) => f.code === "repeated-date-differs")).toHaveLength(1);
      expect(m.dedCells.get("card|2027-01-04")?.differs).toBeDefined();
    });
  }
  it("'X' on both sheets agrees", () => {
    const m = matchScheduleFile([two, sheet("B2", [[d("2027-01-04"), "OR", "OR", "x", ""]])], ctx());
    expect(m.flags.filter((f) => f.code === "repeated-date-differs")).toEqual([]);
  });
  it("blank on both sheets agrees", () => {
    const m = matchScheduleFile([one, sheet("A2", [[d("2027-01-04"), "OR", "OR", "", ""]])], ctx());
    expect(m.flags.filter((f) => f.code === "repeated-date-differs")).toEqual([]);
  });
});

describe("a row with no date", () => {
  it("a footer under the last date (blank date, data in it) is skipped without a flag", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "", ""], ["", "2026-11-20", "", "VER:", ""]])], ctx());
    expect(m.flags.filter((f) => f.code === "bad-date")).toEqual([]);
  });
  it("a blank date between dated rows is flagged in plain words", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "", "", ""], ["", "OR", "", "", ""], [d("2027-01-05"), "OR", "", "", ""]])], ctx());
    expect(m.flags.filter((f) => f.code === "bad-date").map((f) => f.message)).toEqual(['Row 3 on "JAN 2027" has no date; it was not read.']);
  });
  it("text that is not a date is still flagged, even under the last date", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "", "", ""], ["Total", "5", "", "", ""]])], ctx());
    expect(m.flags.filter((f) => f.code === "bad-date").map((f) => f.message)).toEqual(['"Total" in A3 on "JAN 2027" is not a date; the row was not read.']);
  });
  it("a sheet with no date at all flags its blank-date rows (nothing comes after a last date)", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [["", "OR", "", "", ""]])], ctx());
    expect(m.flags.filter((f) => f.code === "bad-date")).toHaveLength(1);
  });
});

describe("people the file names only in its list and dedicated columns", () => {
  // AA and BB have columns. CW is named in CARD, JM in OTHER; neither has a column.
  const s = sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "CW", "JM"]]);
  it("are not 'without a column', and are listed with the columns they are named in", () => {
    const m = matchScheduleFile([s], ctx());
    expect(m.staffWithoutColumn).toEqual([]);
    expect(m.flags.filter((f) => f.code === "staff-no-column")).toEqual([]);
    expect(m.staffOnlyInLists).toEqual([{ sheet: "JAN 2027", staffIds: ["c", "j"], headers: ["CARD", "OTHER"] }]);
  });
  it("someone named nowhere is still without a column", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "CW", ""]])], ctx());
    expect(m.staffWithoutColumn).toEqual([{ sheet: "JAN 2027", staffIds: ["j"] }]);
    expect(m.staffOnlyInLists).toEqual([{ sheet: "JAN 2027", staffIds: ["c"], headers: ["CARD"] }]);
  });
  it("a name in a row outside the chosen dates does not count", () => {
    const m = matchScheduleFile([sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "", ""], [d("2027-01-20"), "OR", "OR", "CW", "JM"]])], ctx({ range: { start: "2027-01-01", end: "2027-01-10" } }));
    expect(m.staffWithoutColumn).toEqual([{ sheet: "JAN 2027", staffIds: ["c", "j"] }]);
    expect(m.staffOnlyInLists).toEqual([]);
  });
  it("the window's line names the columns and the people", () => {
    const ini = (id: string) => ({ c: "CW", j: "JM" } as Record<string, string>)[id] ?? "?";
    expect(listsOnlyText([{ sheet: "JAN 2027", staffIds: ["c", "j"], headers: ["CARD", "OTHER"] }], 1, ini)).toBe("Compared only where the file lists them (CARD, OTHER): CW, JM");
    expect(listsOnlyText([], 1, ini)).toBe("");
  });
});

// ------------------------------------------------------------------ the review

const snap = (cells: { staffId: string; date: string; shiftTypeId: string }[]) => ({
  prefs: null,
  staff: STAFF.map(({ aliases: _a, ...s }) => ({ ...s, isActive: true })),
  aliases: [],
  shiftTypes: SHIFTS.map((s) => ({ ...s, isLeave: false })),
  aggColumns: [{ id: "other", label: "OTHER" }],
  countColumns: [{ id: "n", label: "OR", shiftTypeIds: ["or"], sortOrder: 0 }],
  layouts: [],
  baselines: [],
  file: null,
  cells: cells.map((c) => ({ id: c.staffId + c.date, ...c, date: new Date(`${c.date}T00:00:00Z`), isLocked: false, source: "manual", autoMonth: null, autoShiftTypeId: null, notes: null, updatedBy: null, updatedAt: new Date(1) })),
  auto: { staff: [], shiftTypes: [], payPeriods: [], holidays: [], staffOverrides: [], schedulingPreferences: {}, followRules: [], scheduleRequests: [], staffingRequirements: [], requiredFollowers: [] },
  caps: { capOf: () => null, dayFull: () => null },
  // Card #629: who print gives a column (no print rules: every active person in a future month).
  printStaff: STAFF.map((p) => ({ id: p.id, initials: p.initials, employmentTypeId: "et1", isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } })),
  printRules: [],
  printAggs: [],
}) as unknown as MergeData;
const args = (over: Record<string, unknown> = {}) => ({ fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start: "2027-01-04", end: "2027-01-04" }, fileId: null, settings: MERGE_SETTINGS_DEFAULTS, ...over });

describe("the review", () => {
  it("offers the count and list columns for an unmatched header", () => {
    const r = computeReview(args(), [sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "", "", "2"]], ["DATE", "AA", "BB", "CARD", "OTHER", "#"])], "h", snap([]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.columnChoices).toEqual({ counts: [{ id: "n", label: "OR" }], lists: [{ id: "other", label: "OTHER" }] });
    expect((r.review.unmatched as { header: string }[]).map((u) => u.header)).toEqual(["#"]);
  });
  it("'#' mapped to the count column is compared as a count", () => {
    const sheets = [sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "", "", "2"]], ["DATE", "AA", "BB", "CARD", "OTHER", "#"])];
    const r = computeReview(args({ columns: { "#": { kind: "count", countId: "n" } } }), sheets, "h", snap([]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.unmatched).toEqual([]);
    expect(r.match.countCells.get("n|2027-01-04")?.value).toBe(2);
  });
  it("'X' in CARD takes YoSched's CARD holder off; a blank CARD says nothing", () => {
    const yo = snap([{ staffId: "a", date: "2027-01-04", shiftTypeId: "card" }]);
    const x = computeReview(args(), [sheet("JAN 2027", [[d("2027-01-04"), "", "OR", "X", ""]])], "h", yo, { defaults: true });
    if (!x.ok) throw new Error(x.error);
    // AA's own column is blank, and CARD says nobody: AA comes off CARD.
    expect(x.rows.filter((r) => r.staffId === "a").map((r) => ({ staffId: r.staffId, file: r.file }))).toEqual([{ staffId: "a", file: { kind: "none" } }]);
    const blank = computeReview(args(), [sheet("JAN 2027", [[d("2027-01-04"), "", "OR", "", ""]])], "h", yo, { defaults: true });
    if (!blank.ok) throw new Error(blank.error);
    expect(blank.rows.filter((r) => r.staffId === "a" && r.file?.kind === "none" && r.from.includes("ded"))).toEqual([]);
  });
  it("names people only in lists, apart from those with no column", () => {
    const r = computeReview(args(), [sheet("JAN 2027", [[d("2027-01-04"), "OR", "OR", "CW", ""]])], "h", snap([]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.staffWithoutColumn).toEqual([{ sheet: "JAN 2027", staffIds: ["j"] }]);
    expect(r.review.staffOnlyInLists).toEqual([{ sheet: "JAN 2027", staffIds: ["c"], headers: ["CARD"] }]);
  });
});

// ------------------------------------------------------------------ the merged file

describe("the merged file leaves list and count columns as the file has them", () => {
  // The shared fixture: ICU is a dedicated column; C is on ICU on Jan 5; X is the off code; the
  // count column "#" counts OR and ORL.
  const R = { start: "2026-01-01", end: "2026-01-31" };
  const mctx = (): MatchContext => ({
    staff: [{ id: "a", initials: "AA", name: "A", aliases: [] }, { id: "b", initials: "BB", name: "B", aliases: [] }, { id: "c", initials: "CC", name: "C", aliases: [] }],
    shiftTypes: input().shiftTypes.map((s) => ({ id: s.id, code: s.code, dedicatedColumn: !!s.dedicatedColumn, isOffShift: s.isOffShift })),
    aggColumns: [{ id: "agg1", label: "OTHER" }],
    countColumns: [{ id: "c1", label: "#" }],
    settings: defaultMatchSettings("MM-DD" as never),
    layout: null,
    range: R,
  });
  const writes = (rows: unknown[][]) => {
    const read = { ok: true as const, kind: "csv" as const, sheets: [{ name: "MD", rows: rows as RawSheet["rows"] }] } as never;
    const match = matchScheduleFile((read as { sheets: RawSheet[] }).sheets, mctx());
    return originalWrites({ read, match, input: input(), range: R, settings: { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" as const }, now: NOW, allInitials: mctx().staff.map((s) => s.initials) });
  };
  const head = ["DATE", "AA", "ICU", "OTHER", "#"];
  it("a list cell and a count cell that differ from YoSched are not written", () => {
    const w = writes([head, ["2026-01-02", "ORL", "", "ZZ", "9"]]);
    expect(w.filter((x) => x.col === 3 || x.col === 4)).toEqual([]);
  });
  it("'X' in a dedicated column where YoSched has nobody is not overwritten", () => {
    const w = writes([head, ["2026-01-03", "CALL", "X", "", ""]]);
    expect(w.filter((x) => x.col === 2)).toEqual([]);
  });
  it("'X' in a dedicated column where YoSched has someone gets YoSched's value", () => {
    const w = writes([head, ["2026-01-05", "", "X", "", ""]]);
    expect(w.filter((x) => x.col === 2).map((x) => x.text)).toEqual(["CC"]);
  });
  it("a dedicated cell naming someone YoSched does not have there is cleared, as before", () => {
    const w = writes([head, ["2026-01-03", "CALL", "AA", "", ""]]);
    expect(w.filter((x) => x.col === 2).map((x) => x.value)).toEqual([{ kind: "empty" }]);
  });
});
