import { describe, it, expect } from "vitest";
import { matchScheduleFile, defaultMatchSettings, type MatchContext } from "../merge-file-match";
import type { RawSheet } from "../merge-file-read";
import { computeReview, type MergeData } from "../merge-review-run";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";
import { MERGE_SKIP } from "../merge-skip";
import { needsAnswer, mayStage } from "../merge-show-now";

// Card #993 P3b, review #7102: "Don't import" is sent as MERGE_SKIP in this upload's codes / names.
// Leaving the text out would fall back to a remembered pairing; the skip value never reads it, not
// even through one, while a real code or a person's initials still win as always.

const d = (iso: string) => ({ date: iso });

describe("codes: Don't import", () => {
  const ST = [
    { id: "pre", code: "PRE", dedicatedColumn: false, isOffShift: false },
    { id: "or", code: "OR", dedicatedColumn: false, isOffShift: false },
  ];
  const remembered = ST.map((s) => (s.id === "pre" ? { ...s, aliases: ["PREOP"] } : s));
  const ctx = (over: Partial<MatchContext> = {}): MatchContext => ({
    staff: [{ id: "a", initials: "AA", name: "Ann", aliases: [] }],
    shiftTypes: ST,
    aggColumns: [],
    countColumns: [],
    settings: defaultMatchSettings("MM-DD" as never),
    layout: null,
    range: { start: "2027-01-01", end: "2027-01-31" },
    ...over,
  });
  const file: RawSheet[] = [{ name: "JAN 2027", rows: [["DATE", "AA"], [d("2027-01-04"), "PREOP"], [d("2027-01-05"), "OR"]] as RawSheet["rows"] }];

  it("is not read through a remembered pairing (left out, it would be)", () => {
    expect(matchScheduleFile(file, ctx({ shiftTypes: remembered })).staffCells.get("a|2027-01-04")?.value).toEqual({ kind: "code", shiftTypeId: "pre", text: "PREOP" });
    const m = matchScheduleFile(file, ctx({ shiftTypes: remembered, codes: { PREOP: MERGE_SKIP } }));
    expect(m.staffCells.get("a|2027-01-04")?.value).toEqual({ kind: "unknown-code", text: "PREOP" });
    expect(m.unknownCodes.map((u) => u.normalized)).toEqual(["PREOP"]);
  });
  it("a real code still wins", () => {
    const m = matchScheduleFile(file, ctx({ codes: { OR: MERGE_SKIP } }));
    expect(m.staffCells.get("a|2027-01-05")?.value).toEqual({ kind: "code", shiftTypeId: "or", text: "OR" });
  });
});

describe("names: Don't import", () => {
  const STAFF = [
    { id: "pn", initials: "PN", name: "Pat", aliases: [] as string[] },
    { id: "cw", initials: "CW", name: "Cy", aliases: ["CWr"] as string[] },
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
  const file: RawSheet[] = [{ name: "JAN 2027", rows: [["DATE", "ICU", "OTHER"], [d("2027-01-04"), "cwr", "PN:CWr"]] as RawSheet["rows"] }];

  it("is not read through a remembered other name, in a list or a dedicated column", () => {
    expect(matchScheduleFile(file, ctx()).aggCells.get("other|2027-01-04")?.staffIds).toEqual(["pn", "cw"]);
    const m = matchScheduleFile(file, ctx({ names: { CWR: MERGE_SKIP } }));
    expect(m.aggCells.get("other|2027-01-04")).toMatchObject({ staffIds: ["pn"], unknown: ["CWr"] });
    expect(m.dedCells.get("icu|2027-01-04")?.staffIds ?? []).toEqual([]);
    expect(m.unknownNames.map((u) => u.normalized)).toEqual(["CWR"]);
  });
  it("initials still win", () => {
    const m = matchScheduleFile(file, ctx({ names: { PN: MERGE_SKIP } }));
    expect(m.aggCells.get("other|2027-01-04")?.staffIds).toContain("pn");
  });
});

describe("the review accepts the skip value; anything else unknown is still refused", () => {
  const snap = (codeAliases: { shiftTypeId: string; alias: string }[] = []) => ({
    prefs: null,
    staff: [{ id: "a", initials: "AA", name: "Ann", isActive: true }],
    aliases: [],
    shiftTypes: [{ id: "pre", code: "PRE" }].map((s) => ({ ...s, dedicatedColumn: false, isOffShift: false, isLeave: false })),
    aggColumns: [], countColumns: [], layouts: [], baselines: [], file: null, cells: [],
    auto: { staff: [], shiftTypes: [], payPeriods: [], holidays: [], staffOverrides: [], schedulingPreferences: {}, followRules: [], scheduleRequests: [], staffingRequirements: [], requiredFollowers: [] },
    caps: { capOf: () => null, dayFull: () => null },
    printStaff: [{ id: "a", initials: "AA", employmentTypeId: "et1", isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } }],
    printRules: [], printAggs: [],
    codeAliases,
  }) as unknown as MergeData;
  const args = (over: Record<string, unknown>) => ({ fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start: "2027-01-04", end: "2027-01-05" }, fileId: null, settings: MERGE_SETTINGS_DEFAULTS, ...over });
  const file: RawSheet[] = [{ name: "JAN 2027", rows: [["DATE", "AA"], [d("2027-01-04"), "PREOP"]] as RawSheet["rows"] }];

  it("a skipped code is still asked about, counts as answered, and compares nothing", () => {
    const r = computeReview(args({ codes: { PREOP: MERGE_SKIP } }) as never, file, "h", snap([{ shiftTypeId: "pre", alias: "PREOP" }]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect((r.review.unknownCodes as { normalized: string }[] | undefined)?.map((u) => u.normalized)).toEqual(["PREOP"]);
    expect(r.rows.filter((x) => x.staffId === "a")).toEqual([]);
    const need = needsAnswer(r.review as never, { codes: { PREOP: MERGE_SKIP }, names: {}, dateCols: {} });
    expect(need.codes).toBe(0);
    expect(mayStage(need, false)).toBe(true);
  });
  it("a skipped name is accepted too", () => {
    const r = computeReview(args({ names: { CWR: MERGE_SKIP } }) as never, file, "h", snap(), { defaults: true });
    expect(r.ok).toBe(true);
  });
  it("any other id that names nothing is still refused (400): the skip value is the only exception", () => {
    for (const a of [{ codes: { PREOP: "!skipx" } }, { names: { CWR: "skip" } }]) {
      const r = computeReview(args(a) as never, file, "h", snap(), { defaults: true });
      expect(!r.ok && r.status).toBe(400);
    }
  });
  it("rollback: a server without P3b refuses the skip value instead of reading the cells", () => {
    // The old check: every chosen id must be a shift type / person that exists. MERGE_SKIP never is.
    expect(["pre"].includes(MERGE_SKIP)).toBe(false);
    expect(/^[a-z0-9]+$/.test(MERGE_SKIP)).toBe(false); // ids are cuids or seeded [a-z0-9]
  });
});
