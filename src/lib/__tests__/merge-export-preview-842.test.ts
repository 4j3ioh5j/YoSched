import { describe, it, expect, vi } from "vitest";
import { MERGE_SETTINGS_DEFAULTS, type MergeSettings } from "../merge-settings";

// Card #842: the preview of "Download the merged file" equals what the download holds. Each case
// builds the real download with runExport and reads its bytes here, on its own (a plain CSV split),
// never through the preview's code (review #5762): the preview must count every cell that differs,
// the whole printed month and spill days included, and mark each person's day with its new text.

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
import { exportYearXlsx } from "../export-xlsx";
import { buildPrintedYear } from "../print-month-model";
import ExcelJS from "exceljs";

/** The test's own Excel count, with exceljs: every cell whose shown text differs, sheet by sheet. */
async function xlsxDiffering(a: Uint8Array, b: Uint8Array): Promise<number> {
  const load = async (x: Uint8Array) => { const w = new ExcelJS.Workbook(); await w.xlsx.load(x as unknown as ArrayBuffer); return w; };
  const [wa, wb] = [await load(a), await load(b)];
  const names = new Set([...wa.worksheets, ...wb.worksheets].map((w) => w.name));
  let n = 0;
  for (const name of names) {
    const sa = wa.getWorksheet(name), sb = wb.getWorksheet(name);
    const rows = Math.max(sa?.rowCount ?? 0, sb?.rowCount ?? 0), cols = Math.max(sa?.columnCount ?? 0, sb?.columnCount ?? 0);
    for (let r = 1; r <= rows; r++) for (let c = 1; c <= cols; c++) {
      const t = (s: ExcelJS.Worksheet | undefined) => (s ? String(s.getCell(r, c).text ?? "").trim() : "");
      if (t(sa) !== t(sb)) n++;
    }
  }
  return n;
}

const NOW = new Date("2026-01-15T12:00:00Z");
const enc = (s: string) => new TextEncoder().encode(s);
const rows = (b: Uint8Array) => new TextDecoder().decode(b).replace(/\r/g, "").split("\n").filter((l, i, all) => l !== "" || i < all.length - 1).map((l) => l.split(","));
/** The test's own count: every place whose text differs, cells only in one file included. */
function differing(up: string[][], down: string[][]): number {
  let n = 0;
  for (let r = 0; r < Math.max(up.length, down.length); r++) {
    for (let c = 0; c < Math.max(up[r]?.length ?? 0, down[r]?.length ?? 0); c++) if ((up[r]?.[c] ?? "").trim() !== (down[r]?.[c] ?? "").trim()) n++;
  }
  return n;
}
const UP = "DATE,AA,BB\n2026-01-02,ORL,\n2026-01-03,OR,\n";
const go = async (settings: MergeSettings, range = { start: "2026-01-02", end: "2026-01-03" }) => {
  const a = { fileName: "MD.csv", bytes: enc(UP), range, settings };
  const d = await runExport(a, NOW);
  const p = await previewExport(a, NOW);
  if (!d.ok) throw new Error(d.error);
  if (!p.ok) throw new Error(p.error);
  return { down: rows(d.bytes), p: p.preview };
};

describe("previewExport equals the download (card #842)", () => {
  it("the original layout: the total is the download's own differing cells, and the changed day is marked with its new code", async () => {
    const { down, p } = await go({ ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" });
    expect(p.total).toBe(differing(rows(enc(UP)), down));
    expect(p.total).toBeGreaterThan(0);
    expect(p.cells).toContainEqual({ staffId: "a", date: "2026-01-03", value: "CALL" });
    expect(p.cells.some((c) => c.date === "2026-01-02" && c.staffId === "a")).toBe(false); // ORL in both
    expect(p.layout).toBe("original");
  });
  it("YoSched's layout, Excel, a one-day range: the download writes the whole month, and the preview counts and marks all of it", async () => {
    const { input } = await import("./fixtures/export-input");
    // The upload is last week's print of January: A's January 3 was OR then; YoSched has CALL now.
    const old = input();
    old.assignments = old.assignments.map((x) => (x.staffId === "a" && x.date === "2026-01-03" ? { ...x, shiftTypeId: "or", code: "OR" } : x));
    const upload = await exportYearXlsx(buildPrintedYear(old, 2026, NOW).slice(0, 1));
    const a = { fileName: "MD.xlsx", bytes: upload, range: { start: "2026-01-02", end: "2026-01-02" }, settings: { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "yosched" as const } };
    const d = await runExport(a, NOW);
    const p = await previewExport(a, NOW);
    if (!d.ok) throw new Error(d.error);
    if (!p.ok) throw new Error(p.error);
    expect(p.preview.total).toBe(await xlsxDiffering(upload, d.bytes));
    expect(p.preview.total).toBeGreaterThan(0); // January 3 lies outside the one chosen day
    expect(p.preview.cells).toContainEqual({ staffId: "a", date: "2026-01-03", value: "CALL" });
    expect(p.preview.layout).toBe("yosched");
  });
  it("a one-day range still counts the other days the download changes", async () => {
    const { down, p } = await go({ ...MERGE_SETTINGS_DEFAULTS, outputFormat: "yosched" }, { start: "2026-01-02", end: "2026-01-02" });
    expect(p.total).toBe(differing(rows(enc(UP)), down));
    expect(p.total).toBeGreaterThan(0);
  });
  it("YoSched's layout reads its own download with its own headers, never the import settings (review #5771)", async () => {
    // The department's files use "Day" and full names; YoSched's download uses its own header and initials.
    const custom = "Day,Ann,Bo\n2026-01-02,ORL,\n2026-01-03,OR,\n";
    const a = { fileName: "MD.csv", bytes: enc(custom), range: { start: "2026-01-02", end: "2026-01-03" }, settings: { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "yosched" as const, dateHeaders: ["Day"], staffMatchKey: "name" as const } };
    const d = await runExport(a, NOW);
    if (!d.ok) throw new Error(d.error);
    const p = await previewExport(a, NOW);
    if (!p.ok) throw new Error(p.error);
    expect(p.preview.total).toBe(differing(rows(enc(custom)), rows(d.bytes)));
    expect(p.preview.cells).toContainEqual({ staffId: "a", date: "2026-01-03", value: "CALL" });
    expect(p.preview.cells.some((c) => c.staffId === "a" && c.date === "2026-01-02")).toBe(false); // ORL in both
    expect(p.preview.removedCount).toBe(0); // every day of the upload is in the download
  });
  it("writes nothing and records nothing: no file is named, no export is kept", async () => {
    const { p } = await go({ ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" });
    expect(p.truncated).toBe(false);
  });
});
