import { describe, it, expect } from "vitest";
import { computeReview, type MergeData } from "../merge-review-run";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";
import type { RawSheet } from "../merge-file-read";

// Card #611 slice 6a: list columns are compared with who print lists in them (shown, never
// merged). b has no column of their own (a print rule shows only et1), so the catch-all
// column OTHER lists b on a day b works.

const snap = (cells: { staffId: string; date: string; shiftTypeId: string }[]) => ({
  prefs: null,
  staff: [{ id: "a", initials: "AA", name: "Ann" }, { id: "b", initials: "BB", name: "Bo" }],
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
  ],
  printRules: [{ enabled: true, mode: "include", employmentTypeIds: ["et1"], minFtePercentage: null, maxFtePercentage: null, conditions: [] }],
  printAggs: [{ id: "agg1", label: "OTHER", enabled: true, isOther: true, suppressMembers: true, employmentTypeIds: [], minFtePercentage: null, maxFtePercentage: null, conditions: [], conditionScope: "day", criteria: null, criteriaBase: null }],
}) as unknown as MergeData;

const sheet = (other: string): RawSheet[] => [{ name: "DEC 2026", rows: [["DATE", "AA", "OTHER"], [{ date: "2026-12-07" }, "OR", other]] }];
const args = { fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start: "2026-12-07", end: "2026-12-07" }, fileId: null, settings: MERGE_SETTINGS_DEFAULTS };
const live = [{ staffId: "a", date: "2026-12-07", shiftTypeId: "or" }, { staffId: "b", date: "2026-12-07", shiftTypeId: "or" }];

describe("list columns in the review", () => {
  it("a list column that agrees with print's list → no difference, and it is never a pick", () => {
    const r = computeReview(args, sheet("BB"), "h", snap(live), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.listColumnsCompared).toBe(true);
    expect(r.review.listDiffs).toEqual([]);
    expect(r.rows.every((x) => x.staffId !== "b")).toBe(true);
  });
  // b has no column of their own: the list is the only place the file speaks about b.
  it("a list column that differs → shown, naming who is only in the file and only in YoSched", () => {
    const r = computeReview(args, sheet("AA"), "h", snap(live), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    const d = (r.review.listDiffs as { onlyInFile: string[]; onlyInYoSched: string[] }[])[0];
    expect(d).toMatchObject({ onlyInFile: ["a"], onlyInYoSched: ["b"] });
    expect(r.rows.some((x) => x.staffId === "b")).toBe(false); // never merged
  });
  it("a blank list cell in the file says nothing (blank cells are ignored, the owner's rule)", () => {
    const r = computeReview(args, sheet(""), "h", snap(live), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.review.listDiffs).toEqual([]);
  });
});

// Review #3626: print decides a month's list members with the weekend spill day included (the
// next month's first day when the month ends on the weekend's first day), so the review must read
// it even for a short range in the middle of the month.
import { liveSpan } from "../merge-review-run";
describe("liveSpan covers the print spill day", () => {
  it("a range inside October reads through November 1", () => {
    expect(liveSpan({ start: "2026-10-15", end: "2026-10-15" }, []).end >= "2026-11-01").toBe(true);
  });
  it("and starts at the first of the month", () => {
    expect(liveSpan({ start: "2026-10-15", end: "2026-10-15" }, []).start).toBe("2026-10-01");
  });
});

// Card #611 slice 6b-2b: a cell a not-yet-confirmed download holds (YoSched's value) while this
// upload still shows something else is marked "sent", with that download.
describe("sent, not confirmed, in the review", () => {
  const withExports = (exports: unknown[]) => {
    const base = snap([{ staffId: "a", date: "2026-12-07", shiftTypeId: "or" }]) as unknown as { shiftTypes: unknown[] };
    return { ...base, shiftTypes: [...base.shiftTypes, { id: "call", code: "CALL", dedicatedColumn: false, isOffShift: false, isLeave: false }], exports } as unknown as MergeData;
  };
  const D = new Date("2026-12-07T00:00:00Z");
  const sheetA = (v: string): RawSheet[] => [{ name: "DEC 2026", rows: [["DATE", "AA"], [{ date: "2026-12-07" }, v]] }];
  const settingsX = { ...args, settings: { ...MERGE_SETTINGS_DEFAULTS } };
  it("marks the row with the newest unconfirmed download holding YoSched's value; lists the downloads", () => {
    const r = computeReview(settingsX, sheetA("CALL"), "h", withExports([
      { id: "e2", exportedAt: new Date(20), rangeStart: D, rangeEnd: D, layout: "yosched", fileName: "f", cells: [{ staffId: "a", date: D, value: "or" }] },
      { id: "e1", exportedAt: new Date(10), rangeStart: D, rangeEnd: D, layout: "yosched", fileName: "f", cells: [{ staffId: "a", date: D, value: "or" }] },
    ]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    const row = (r.review.rows as { staffId: string; sent: unknown }[]).find((x) => x.staffId === "a");
    expect(row?.sent).toMatchObject({ exportId: "e2" });
    expect((r.review.exports as unknown[]).length).toBe(2);
  });
  it("a download holding another value says nothing", () => {
    const r = computeReview(settingsX, sheetA("CALL"), "h", withExports([
      { id: "e1", exportedAt: new Date(10), rangeStart: D, rangeEnd: D, layout: "yosched", fileName: "f", cells: [{ staffId: "a", date: D, value: "x" }] },
    ]), { defaults: true });
    if (!r.ok) throw new Error(r.error);
    expect((r.review.rows as { staffId: string; sent: unknown }[]).find((x) => x.staffId === "a")?.sent).toBeNull();
  });
});
