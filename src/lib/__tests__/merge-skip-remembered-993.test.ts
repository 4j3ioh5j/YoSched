import { describe, it, expect } from "vitest";
import { matchScheduleFile, defaultMatchSettings, type MatchContext } from "../merge-file-match";
import type { RawSheet } from "../merge-file-read";
import { computeReview, type MergeData } from "../merge-review-run";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";
import { MERGE_SKIP } from "../merge-skip";

// Card #993 P3c: "Don't import" remembered. Per text: this upload's choice → a remembered pairing → a
// remembered skip → unknown. A remembered skip is not asked about again, its cells are not read, and
// they are counted (only inside the compared range). Review #7115 W3: a name skipped in a dedicated
// cell stays unknown ON THE CELL, so no removal is inferred from that cell.

const d = (iso: string) => ({ date: iso });

describe("codes remembered as Don't import", () => {
  const ST = [
    { id: "pre", code: "PRE", dedicatedColumn: false, isOffShift: false },
    { id: "or", code: "OR", dedicatedColumn: false, isOffShift: false },
  ];
  const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
    staff: [{ id: "a", initials: "AA", name: "Ann", aliases: [] }, { id: "b", initials: "BB", name: "Bo", aliases: [] }],
    shiftTypes: ST,
    aggColumns: [],
    countColumns: [],
    settings: defaultMatchSettings("MM-DD" as never),
    layout: null,
    range: { start: "2027-01-04", end: "2027-01-05" },
    ...over,
  });
  const file: RawSheet[] = [{ name: "JAN 2027", rows: [
    ["DATE", "AA", "BB"],
    [d("2027-01-03"), "PREOP", "PREOP"], // outside the range: not counted
    [d("2027-01-04"), "PREOP", "PREOP"],
    [d("2027-01-05"), "OR", "preop"],
  ] as RawSheet["rows"] }];

  it("is not asked about, not flagged, not read, and its cells in the range are counted", () => {
    const m = matchScheduleFile(file, ctx({ skipCodes: new Set(["PREOP"]) }));
    expect(m.unknownCodes).toEqual([]);
    expect(m.flags.filter((f) => f.code === "unknown-code")).toEqual([]);
    expect(m.staffCells.get("a|2027-01-04")?.value).toEqual({ kind: "unknown-code", text: "PREOP" });
    expect(m.notImported).toBe(3);
  });
  it("without it, the text is asked about and nothing is counted", () => {
    const m = matchScheduleFile(file, ctx());
    expect(m.unknownCodes.map((u) => u.normalized)).toEqual(["PREOP"]);
    expect(m.notImported).toBe(0);
  });
  it("this upload's choice wins over it", () => {
    const m = matchScheduleFile(file, ctx({ skipCodes: new Set(["PREOP"]), codes: { PREOP: "or" } }));
    expect(m.staffCells.get("a|2027-01-04")?.value).toEqual({ kind: "code", shiftTypeId: "or", text: "PREOP" });
    expect(m.notImported).toBe(0);
  });
  it("a remembered pairing wins over it (both forms: the alias is read)", () => {
    const m = matchScheduleFile(file, ctx({ skipCodes: new Set(["PREOP"]), shiftTypes: ST.map((s) => (s.id === "pre" ? { ...s, aliases: ["PreOp"] } : s)) }));
    expect(m.staffCells.get("b|2027-01-05")?.value).toEqual({ kind: "code", shiftTypeId: "pre", text: "preop" });
    expect(m.notImported).toBe(0);
  });
  it("Don't import chosen now: still listed (the choice can change) and counted too", () => {
    const m = matchScheduleFile(file, ctx({ codes: { PREOP: MERGE_SKIP } }));
    expect(m.unknownCodes.map((u) => u.normalized)).toEqual(["PREOP"]);
    expect(m.notImported).toBe(3);
  });
});

describe("names remembered as Don't import", () => {
  const STAFF = [
    { id: "pn", initials: "PN", name: "Pat", aliases: [] as string[] },
    { id: "cw", initials: "CW", name: "Cy", aliases: [] as string[] },
  ];
  const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
    staff: STAFF,
    shiftTypes: [{ id: "icu", code: "ICU", dedicatedColumn: true, isOffShift: false }],
    aggColumns: [{ id: "other", label: "OTHER" }],
    countColumns: [],
    settings: { ...defaultMatchSettings("MM-DD" as never), nameSeparators: ":", askListNames: true },
    layout: null,
    range: { start: "2027-01-01", end: "2027-01-31" },
    ...over,
  });
  const file: RawSheet[] = [{ name: "JAN 2027", rows: [["DATE", "ICU", "OTHER"], [d("2027-01-04"), "Locum", "PN:Locum"], [d("2027-01-05"), "PN", ""]] as RawSheet["rows"] }];

  it("stays unknown on the cell, is not asked about or flagged, and each column-day is counted once", () => {
    const m = matchScheduleFile(file, ctx({ skipNames: new Set(["LOCUM"]) }));
    expect(m.dedCells.get("icu|2027-01-04")).toMatchObject({ staffIds: [], unknown: ["Locum"] });
    expect(m.aggCells.get("other|2027-01-04")).toMatchObject({ staffIds: ["pn"], unknown: ["Locum"] });
    expect(m.unknownNames).toEqual([]);
    expect(m.flags.filter((f) => f.code === "unknown-initials")).toEqual([]);
    expect(m.notImported).toBe(2);
  });
  it("a list column not asked about counts nothing", () => {
    const m = matchScheduleFile(file, ctx({ skipNames: new Set(["LOCUM"]), settings: { ...defaultMatchSettings("MM-DD" as never), nameSeparators: ":" } }));
    expect(m.notImported).toBe(1); // the dedicated cell only
  });
  it("this upload's pick wins over it", () => {
    const m = matchScheduleFile(file, ctx({ skipNames: new Set(["LOCUM"]), names: { LOCUM: "cw" } }));
    expect(m.dedCells.get("icu|2027-01-04")?.staffIds).toEqual(["cw"]);
    expect(m.notImported).toBe(0);
  });
});

describe("review #7115 W3: a skipped name in a dedicated cell infers no removal", () => {
  const snap = () => ({
    prefs: null,
    staff: [{ id: "pn", initials: "PN", name: "Pat", isActive: true }],
    aliases: [],
    shiftTypes: [{ id: "icu", code: "ICU", dedicatedColumn: true, isOffShift: false, isLeave: false }],
    aggColumns: [], countColumns: [], layouts: [], baselines: [], file: null,
    // Pat works ICU on the 4th in YoSched; the file's ICU cell names only someone skipped.
    cells: [{ id: "c1", staffId: "pn", date: new Date("2027-01-04T00:00:00Z"), shiftTypeId: "icu", isLocked: false, source: "manual", autoMonth: null, autoShiftTypeId: null, notes: null, updatedBy: null, updatedAt: new Date("2026-12-01T00:00:00Z") }],
    auto: { staff: [], shiftTypes: [], payPeriods: [], holidays: [], staffOverrides: [], schedulingPreferences: {}, followRules: [], scheduleRequests: [], staffingRequirements: [], requiredFollowers: [] },
    caps: { capOf: () => null, dayFull: () => null },
    printStaff: [{ id: "pn", initials: "PN", employmentTypeId: "et1", isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } }],
    printRules: [], printAggs: [],
    codeAliases: [],
    skips: [{ kind: "name", normalized: "LOCUM" }],
  }) as unknown as MergeData;
  const args = { fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start: "2027-01-04", end: "2027-01-04" }, fileId: null, settings: MERGE_SETTINGS_DEFAULTS };
  const file: RawSheet[] = [{ name: "JAN 2027", rows: [["DATE", "ICU"], [d("2027-01-04"), "Locum"]] as RawSheet["rows"] }];

  it("no row moves Pat off ICU; nothing is asked; the review says 1 cell not imported", () => {
    const r = computeReview(args as never, file, "h", snap(), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.rows.filter((x) => x.staffId === "pn")).toEqual([]);
    expect(r.review.unknownNames).toEqual([]);
    expect(r.review.notImported).toBe(1);
    expect(r.review.skipTexts).toEqual({ codes: [], names: ["LOCUM"] });
  });
});
