import { describe, it, expect } from "vitest";
import { computeReview, outsideRangeError, type MergeData } from "../merge-review-run";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";
import { sheetsForRange, defaultMatchSettings } from "../merge-file-match";
import { groupUnmatched, noColumnText } from "../merge-dialog-text";
import type { RawSheet } from "../merge-file-read";

// Card #624: the owner's first test merged a 2026 workbook (one sheet per month) against dates in
// February 2027. The review must say so plainly, read only the sheets in the range, and offer
// nothing to record or download when nothing was compared.

const snap = (cells: { staffId: string; date: string; shiftTypeId: string }[]) => ({
  prefs: null,
  staff: [{ id: "a", initials: "AA", name: "Ann", isActive: true }, { id: "b", initials: "BB", name: "Bo", isActive: true }, { id: "c", initials: "CC", name: "Cy", isActive: false }, { id: "d", initials: "DD", name: "Di", isActive: false }],
  aliases: [],
  shiftTypes: [{ id: "or", code: "OR", dedicatedColumn: false, isOffShift: false, isLeave: false }],
  aggColumns: [{ id: "agg1", label: "OTHER" }],
  countColumns: [],
  layouts: [],
  baselines: [],
  file: null,
  cells: cells.map((c) => ({ id: c.staffId + c.date, ...c, date: new Date(`${c.date}T00:00:00Z`), isLocked: false, source: "manual", autoMonth: null, autoShiftTypeId: null, notes: null, updatedBy: null, updatedAt: new Date(1) })),
  auto: { staff: [], shiftTypes: [], payPeriods: [], holidays: [], staffOverrides: [], schedulingPreferences: {}, followRules: [], scheduleRequests: [], staffingRequirements: [], requiredFollowers: [] },
  caps: { capOf: () => null, dayFull: () => null },
  printStaff: [
    { id: "a", initials: "AA", employmentTypeId: "et1", isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } },
    { id: "b", initials: "BB", employmentTypeId: "et2", isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } },
    { id: "c", initials: "CC", employmentTypeId: "et1", isActive: false, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } },
    { id: "d", initials: "DD", employmentTypeId: "et1", isActive: false, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } },
  ],
  printRules: [{ enabled: true, mode: "include", employmentTypeIds: ["et1"], minFtePercentage: null, maxFtePercentage: null, conditions: [] }],
  printAggs: [{ id: "agg1", label: "OTHER", enabled: true, isOther: true, suppressMembers: true, employmentTypeIds: [], minFtePercentage: null, maxFtePercentage: null, conditions: [], conditionScope: "day", criteria: null, criteriaBase: null }],
}) as unknown as MergeData;

const MON = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const pad = (n: number) => String(n).padStart(2, "0");
// Every month of 2026: a title row, the header (one unknown header "STa"), and the 10th.
const year2026: RawSheet[] = MON.map((m, i) => ({
  name: `${m} 2026`,
  rows: [[`${m} 2026 MD SCHEDULE`], ["DATE", "AA", "BB", "STa"], [{ date: `2026-${pad(i + 1)}-10` }, "OR", "OR", "X"]],
}));
const args = (start: string, end = start) => ({ fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start, end }, fileId: null, settings: MERGE_SETTINGS_DEFAULTS });

describe("a file outside the chosen dates", () => {
  it("a 2026 workbook against February 2027 → a plain error naming the months the file covers", () => {
    const r = computeReview(args("2027-02-01"), year2026, "h", snap([]), { defaults: true });
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.status).toBe(400);
    expect(r.error).toBe("None of this file's sheets is in the chosen dates (Feb 1, 2027). The file covers January 2026 to December 2026. Choose dates inside it, or choose the file for those dates.");
  });
  it("apply (defaults off) refuses the same file the same way", () => {
    const r = computeReview(args("2027-02-01"), year2026, "h", snap([]), { defaults: false });
    expect(r.ok).toBe(false);
  });
  it("a sheet in the range with no dated rows in it → nothing compared → an error, never an empty OK", () => {
    const sheets: RawSheet[] = [{ name: "FEB 2027", rows: [["DATE", "AA"], [{ date: "2027-02-20" }, "OR"]] }];
    const r = computeReview(args("2027-02-01"), sheets, "h", snap([]), { defaults: true });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/no dated rows in the chosen dates \(Feb 1, 2027\)/);
  });
  it("a sheet still waiting for its date column to be chosen is not an error: the choice is shown, nothing is compared", () => {
    const sheets: RawSheet[] = [{ name: "FEB 2027", rows: [["DATE", "AA", "DATE"], [{ date: "2027-02-01" }, "OR", { date: "2027-02-01" }]] }];
    const r = computeReview(args("2027-02-01"), sheets, "h", snap([]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.compared).toBe(false);
    expect(r.match.datesSeen).toEqual([]);
  });
  it("such a sheet is kept even when its name is outside the range (resolved once chosen)", () => {
    const sheets: RawSheet[] = [{ name: "JAN 2026", rows: [["DATE", "AA", "DATE"], [{ date: "2026-01-05" }, "OR", { date: "2026-01-05" }]] }];
    const fit = sheetsForRange(sheets, defaultMatchSettings("MM-DD" as never), { start: "2027-02-01", end: "2027-02-01" });
    expect(fit.keep.map((s) => s.name)).toEqual(["JAN 2026"]);
    const chosen = sheetsForRange(sheets, defaultMatchSettings("MM-DD" as never), { start: "2027-02-01", end: "2027-02-01" }, { "JAN 2026": 0 });
    expect(chosen.keep).toEqual([]);
  });
  it("a review that compared dates says so", () => {
    const r = computeReview(args("2026-03-10"), year2026, "h", snap([]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.compared).toBe(true);
  });
  it("the error for one outside month names just that month", () => {
    expect(outsideRangeError({ start: "2027-02-01", end: "2027-02-28" }, [{ name: "MAR 2026", year: 2026, month: 2 }]))
      .toBe("None of this file's sheets is in the chosen dates (Feb 1, 2027 to Feb 28, 2027). The file covers March 2026. Choose dates inside it, or choose the file for those dates.");
  });
});

describe("only the sheets in the range are read", () => {
  it("a day in March reads only MAR 2026: its unknown header once, no other sheet's flags", () => {
    const r = computeReview(args("2026-03-10"), year2026, "h", snap([]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.match.sheets.map((s) => s.name)).toEqual(["MAR 2026"]);
    const unmatched = r.review.unmatched as { sheet: string; header: string }[];
    expect(unmatched).toEqual([expect.objectContaining({ sheet: "MAR 2026", header: "STa" })]);
    expect(r.match.flags.every((f) => f.sheet === undefined || f.sheet === "MAR 2026")).toBe(true);
  });
  it("a sheet's week either side counts: April 3 also reads MAR 2026", () => {
    const fit = sheetsForRange(year2026, defaultMatchSettings("MM-DD" as never), { start: "2026-04-03", end: "2026-04-03" });
    expect(fit.keep.map((s) => s.name)).toEqual(["MAR 2026", "APR 2026"]);
    expect(fit.outside).toHaveLength(10);
  });
  it("a sheet with no header or no known month is kept (it is flagged when matched)", () => {
    const sheets: RawSheet[] = [{ name: "Notes", rows: [["hello"]] }, { name: "Sheet1", rows: [["DATE", "AA"], ["soon", "OR"]] }];
    const fit = sheetsForRange(sheets, defaultMatchSettings("MM-DD" as never), { start: "2027-02-01", end: "2027-02-01" });
    expect(fit.keep.map((s) => s.name)).toEqual(["Notes", "Sheet1"]);
  });
});

describe("who needs a column of their own", () => {
  // AA and BB have columns. CC and DD are inactive; DD works in the range, CC does not. Card #629:
  // March 2026 is a past month, so print shows only who worked it: DD, not CC.
  it("an inactive person with no work in the range is not listed; one who works there is", () => {
    const r = computeReview(args("2026-03-10"), year2026, "h", snap([{ staffId: "d", date: "2026-03-10", shiftTypeId: "or" }]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.staffWithoutColumn).toEqual([{ sheet: "MAR 2026", staffIds: ["d"] }]);
  });
});

describe("the merge window's text for these", () => {
  const ini = (id: string) => ({ a: "AA", b: "BB", d: "DD" } as Record<string, string>)[id] ?? "?";
  it("the review's {sheet, staffIds} entries become initials, never '?'", () => {
    expect(noColumnText([{ sheet: "JAN 2026", staffIds: ["d"] }, { sheet: "FEB 2026", staffIds: ["d"] }], 2, ini)).toBe("DD");
  });
  it("someone missing on only some sheets is named with those sheets", () => {
    expect(noColumnText([{ sheet: "JAN 2026", staffIds: ["d", "b"] }, { sheet: "FEB 2026", staffIds: ["d"] }], 2, ini)).toBe("BB (JAN 2026), DD");
  });
  it("one picker per header, naming its sheets", () => {
    const g = groupUnmatched([
      { sheet: "JAN 2026", col: 3, header: "STa", reason: "unknown" },
      { sheet: "JAN 2026", col: 4, header: "#", reason: "unknown" },
      { sheet: "FEB 2026", col: 3, header: "STa", reason: "unknown" },
    ]);
    expect(g).toEqual([{ header: "STa", sheets: ["JAN 2026", "FEB 2026"] }, { header: "#", sheets: ["JAN 2026"] }]);
  });
});
