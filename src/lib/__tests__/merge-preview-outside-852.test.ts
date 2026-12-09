import { describe, it, expect, vi } from "vitest";
import { MERGE_SETTINGS_DEFAULTS, type MergeSettings } from "../merge-settings";
import { diffExport, type ExportPreview } from "../merge-export-diff";
import { previewSummary } from "../merge-preview-text";
import type { RawSheet } from "../merge-file-read";
import type { MatchResult } from "../merge-file-match";

// Card #852: "Show what the file will change" counts the upload's days outside the printed months.
// An upload with January to March, a download that prints only January in YoSched's layout: the
// March days are not in the new file, so they are counted ("N on days outside the printed months"),
// whether they sit on the same sheet as January or on a sheet of their own. In the file's own
// layout the download keeps them, so they count only where the download's text differs.

vi.mock("../merge-context", async (orig) => ({ ...(await orig<typeof import("../merge-context")>()), inReviewSnapshot: async (fn: (tx: unknown) => unknown) => fn({ payPeriod: { findMany: async () => [] } }) }));
vi.mock("../export-input-db", async () => {
  const { input } = await import("./fixtures/export-input");
  return { loadExportInput: async () => ({ ...input(), zone: "UTC" }) };
});
vi.mock("../merge-review-run", async (orig) => {
  const real = await orig<typeof import("../merge-review-run")>();
  const pstaff = (id: string, initials: string) => ({ id, initials, employmentTypeId: "ft", isActive: true, ftePercentage: 1, fixedHoursPerPp: null, employmentType: { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 1 } });
  const snap = {
    prefs: null,
    staff: [{ id: "a", initials: "AA", name: "Ann", isActive: true }, { id: "b", initials: "BB", name: "Bo", isActive: true }, { id: "c", initials: "CC", name: "Cy", isActive: false }],
    aliases: [],
    shiftTypes: [
      { id: "or", code: "OR", dedicatedColumn: false, isOffShift: false, isLeave: false },
      { id: "orl", code: "ORL", dedicatedColumn: false, isOffShift: false, isLeave: false },
      { id: "call", code: "CALL", dedicatedColumn: false, isOffShift: false, isLeave: false },
      { id: "x", code: "X", dedicatedColumn: false, isOffShift: true, isLeave: false },
      { id: "hol", code: "HOL", dedicatedColumn: false, isOffShift: false, isLeave: true },
      { id: "icu", code: "ICU", dedicatedColumn: true, isOffShift: false, isLeave: false },
    ],
    aggColumns: [], countColumns: [], layouts: [], baselines: [], file: null, cells: [], codeAliases: [],
    auto: { staff: [], shiftTypes: [], payPeriods: [], holidays: [], staffOverrides: [], schedulingPreferences: {}, followRules: [], scheduleRequests: [], staffingRequirements: [], requiredFollowers: [] },
    caps: { capOf: () => null, dayFull: () => null },
    printStaff: [pstaff("a", "AA"), pstaff("b", "BB")],
    printRules: [],
    printAggs: [],
  };
  return { ...real, loadMergeData: async () => snap };
});

import { runExport, previewExport } from "../merge-export-run";
import ExcelJS from "exceljs";

const NOW = new Date("2026-01-15T12:00:00Z");
const enc = (s: string) => new TextEncoder().encode(s);
const rows = (b: Uint8Array) => new TextDecoder().decode(b).replace(/\r/g, "").split("\n").filter((l, i, all) => l !== "" || i < all.length - 1).map((l) => l.split(","));
const JAN_RANGE = { start: "2026-01-02", end: "2026-01-04" };
const YOSCHED: MergeSettings = { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "yosched" };
const ORIGINAL: MergeSettings = { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" };

// January (three rows, so the sheet reads as January) and March on one sheet. March holds three
// people's days with text: AA ORL and BB OR on March 2, AA CALL on March 3 (BB blank).
const ONE_SHEET = "DATE,AA,BB\n2026-01-02,ORL,\n2026-01-03,OR,\n2026-01-04,OR,\n2026-03-02,ORL,OR\n2026-03-03,CALL,\n";
const MARCH_DAYS_WITH_TEXT = 3;

async function preview(fileName: string, bytes: Uint8Array, settings: MergeSettings) {
  const a = { fileName, bytes, range: JAN_RANGE, settings };
  const d = await runExport(a, NOW);
  const p = await previewExport(a, NOW);
  if (!d.ok) throw new Error(d.error);
  if (!p.ok) throw new Error(p.error);
  return { down: d.bytes, p: p.preview as ExportPreview & { outsideCount?: number } };
}

/** A workbook with one sheet per month, written by hand (not by YoSched). */
async function twoSheets(): Promise<Uint8Array> {
  const w = new ExcelJS.Workbook();
  const jan = w.addWorksheet("Jan 2026");
  for (const r of [["DATE", "AA", "BB"], ["2026-01-02", "ORL", ""], ["2026-01-03", "OR", ""]]) jan.addRow(r);
  const mar = w.addWorksheet("Mar 2026");
  for (const r of [["DATE", "AA", "BB"], ["2026-03-02", "ORL", "OR"], ["2026-03-03", "CALL", ""]]) mar.addRow(r);
  return new Uint8Array(await w.xlsx.writeBuffer());
}

describe("the preview counts the upload's days outside the printed months (card #852)", () => {
  it("YoSched's layout, one sheet with January and March: the March days are not in the download, and they are counted", async () => {
    const { down, p } = await preview("MD.csv", enc(ONE_SHEET), YOSCHED);
    // The premise, read from the download itself: it prints no March day.
    expect(rows(down).some((r) => r[0].includes("03/0") || r[0].startsWith("2026-03"))).toBe(false);
    expect(p.outsideCount).toBe(MARCH_DAYS_WITH_TEXT);
  });
  it("YoSched's layout, March on a sheet of its own: its days are counted too", async () => {
    const { p } = await preview("MD.xlsx", await twoSheets(), YOSCHED);
    expect(p.outsideCount).toBe(MARCH_DAYS_WITH_TEXT);
  });
  it("the file's own layout keeps the March days, so they count only where the download's text differs", async () => {
    const { down, p } = await preview("MD.csv", enc(ONE_SHEET), ORIGINAL);
    const up = rows(enc(ONE_SHEET));
    const d = rows(down);
    let differs = 0;
    for (const r of [4, 5]) for (const c of [1, 2]) if ((up[r]?.[c] ?? "").trim() !== (d[r]?.[c] ?? "").trim()) differs++;
    expect(p.outsideCount).toBe(differs);
  });
  it("the days outside are not also counted as \"no longer in the file\"", async () => {
    const { p } = await preview("MD.csv", enc(ONE_SHEET), YOSCHED);
    expect(p.removed).toEqual([]);
  });
});

describe("diffExport: the rows the upload's match left outside the range (card #852)", () => {
  const up: RawSheet[] = [{ name: "S", rows: [["DATE", "AA", "BB"], ["2026-03-02", "ORL", ""], ["2026-03-03", "", ""]] }];
  const empty = { sheets: [], staffCells: new Map(), dedCells: new Map(), aggCells: new Map(), countCells: new Map(), datesSeen: [], staffWithoutColumn: [], staffOnlyInLists: [], unknownCodes: [], unknownNames: [], pickedNames: [], flags: [] };
  const uploadMatch = { ...empty, outsideRows: [{ sheet: "S", row: 1, cols: [1, 2] }, { sheet: "S", row: 2, cols: [1, 2] }] } as unknown as MatchResult;
  const outputMatch = { ...empty, outsideRows: [] } as unknown as MatchResult;
  it("YoSched's layout: each data cell with text on those rows", () => {
    const p = diffExport({ layout: "yosched", upload: up, output: [{ name: "S", rows: [["DATE", "AA", "BB"]] }], uploadMatch, outputMatch, limit: 10 }) as ExportPreview & { outsideCount?: number };
    expect(p.outsideCount).toBe(1);
  });
  it("the file's own layout: only cells whose text differs at the same place", () => {
    const same = diffExport({ layout: "original", upload: up, output: up, uploadMatch, outputMatch, limit: 10 }) as ExportPreview & { outsideCount?: number };
    expect(same.outsideCount).toBe(0);
    const changed: RawSheet[] = [{ name: "S", rows: [["DATE", "AA", "BB"], ["2026-03-02", "ORL", "X"], ["2026-03-03", "", ""]] }];
    const one = diffExport({ layout: "original", upload: up, output: changed, uploadMatch, outputMatch, limit: 10 }) as ExportPreview & { outsideCount?: number };
    expect(one.outsideCount).toBe(1);
  });
});

describe("previewSummary names the days outside the printed months (card #852)", () => {
  const P = (over: Partial<ExportPreview>): ExportPreview => ({ layout: "yosched", total: 0, cells: [], cellCount: 0, other: [], otherCount: 0, removed: [], removedCount: 0, outsideCount: 0, truncated: false, ...over });
  it("with a count", () => {
    expect(previewSummary(P({ total: 4, cellCount: 1, cells: [{ staffId: "a", date: "2026-01-03", value: "CALL" }], ...({ outsideCount: 3 } as object) })))
      .toBe('The download is a new file in YoSched\'s layout. 4 cells of your file will change: 1 person\'s day (marked "code →" on the schedule), 3 on days outside the printed months.');
  });
  it("one cell", () => {
    expect(previewSummary(P({ total: 1, ...({ outsideCount: 1 } as object) }))).toContain(": 1 on a day outside the printed months.");
  });
});

describe("a large sheet outside the range (review #5821)", () => {
  it("every row of a left-out sheet is kept, past JavaScript's limit on the arguments of one call", async () => {
    const { computeReview, loadMergeData } = await import("../merge-review-run");
    const snap = await (loadMergeData as unknown as () => Promise<Parameters<typeof computeReview>[3]>)();
    const N = 300_000;
    const mar: RawSheet = { name: "Mar 2026", rows: [["DATE", "AA", "BB"], ...Array.from({ length: N }, (_, i) => [`2026-03-${String((i % 28) + 1).padStart(2, "0")}`, "OR", ""])] };
    const jan: RawSheet = { name: "Jan 2026", rows: [["DATE", "AA", "BB"], ["2026-01-02", "ORL", ""]] };
    const r = computeReview({ fileName: "MD.xlsx", bytes: new Uint8Array(), range: { start: "2026-01-01", end: "2026-01-31" }, fileId: null, settings: YOSCHED }, [jan, mar], "", snap, { defaults: true, outside: true });
    if (!r.ok) throw new Error(r.error);
    expect(r.match.outsideRows.length).toBe(N);
  }, 60_000);
});
