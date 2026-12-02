import { describe, it, expect } from "vitest";
import type { RawSheet } from "../merge-file-read";
import { computeReview, type MergeData } from "../merge-review-run";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";

// Card #648 slice 1: a difference rejected earlier for this file is not asked again while the file
// proposes the SAME thing, for every consumer of computeReview (the window, Apply, "Show on the
// schedule"). Any other proposal is asked again.

const STAFF = [{ id: "pn", initials: "PN", name: "Pat" }, { id: "nh", initials: "NH", name: "Nan" }];
const ST = [
  { id: "icu", code: "ICU", dedicatedColumn: true, isOffShift: false, isLeave: false },
  { id: "x", code: "X", dedicatedColumn: false, isOffShift: true, isLeave: false },
];
const FILE: RawSheet[] = [{ name: "JAN 2027", rows: [["DATE", "ICU"], [{ date: "2027-01-04" }, "NH"], [{ date: "2027-01-05" }, "PN"]] as RawSheet["rows"] }];

const snap = (rejections: { staffId: string; date: Date; proposalKey: string }[]) => ({
  prefs: null,
  staff: STAFF.map((s) => ({ ...s, isActive: true })),
  aliases: [], shiftTypes: ST, aggColumns: [], countColumns: [], layouts: [], baselines: [], file: { id: "f1", name: "MD" }, cells: [],
  auto: { staff: [], shiftTypes: [], payPeriods: [], holidays: [], staffOverrides: [], schedulingPreferences: {}, followRules: [], scheduleRequests: [], staffingRequirements: [], requiredFollowers: [] },
  caps: { capOf: () => null, dayFull: () => null },
  printStaff: STAFF.map((s) => ({ id: s.id, initials: s.initials, employmentTypeId: "et1", isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } })),
  printRules: [], printAggs: [], codeAliases: [], rejections,
}) as unknown as MergeData;

const review = (rejections: { staffId: string; date: string; proposalKey: string }[]) => {
  const r = computeReview(
    { fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start: "2027-01-04", end: "2027-01-05" }, fileId: "f1", settings: MERGE_SETTINGS_DEFAULTS } as never,
    FILE, "h", snap(rejections.map((x) => ({ ...x, date: new Date(`${x.date}T00:00:00Z`) }))), { defaults: true },
  );
  if (!r.ok) throw new Error(r.error);
  return r;
};
const keys = (r: ReturnType<typeof review>) => r.rows.map((x) => `${x.staffId}|${x.date}`).sort();

describe("rejections remembered for a file", () => {
  it("with none, both differences are asked", () => {
    const r = review([]);
    expect(keys(r)).toEqual(["nh|2027-01-04", "pn|2027-01-05"]);
    expect(r.review.rejectedEarlier).toBe(0);
  });
  it("the same proposal rejected earlier is dropped from rows, picks, warnings and the window, and counted", () => {
    const r = review([{ staffId: "nh", date: "2027-01-04", proposalKey: "shift:icu" }]);
    expect(keys(r)).toEqual(["pn|2027-01-05"]);
    expect(r.picks.has("nh|2027-01-04")).toBe(false);
    expect((r.review.rows as { staffId: string }[]).map((x) => x.staffId)).toEqual(["pn"]);
    expect(r.review.rejectedEarlier).toBe(1);
  });
  it("another proposal for that cell is asked again", () => {
    const r = review([{ staffId: "nh", date: "2027-01-04", proposalKey: "shift:x" }, { staffId: "pn", date: "2027-01-05", proposalKey: "none" }]);
    expect(keys(r)).toEqual(["nh|2027-01-04", "pn|2027-01-05"]);
    expect(r.review.rejectedEarlier).toBe(0);
  });
});
