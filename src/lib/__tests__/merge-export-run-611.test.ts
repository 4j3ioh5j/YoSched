import { describe, it, expect, vi } from "vitest";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";
import { input } from "./fixtures/export-input";

// Card #611 slice 6b-1: the merged-file export reads YoSched in one read-only snapshot and writes
// the upload's own kind: a CSV keeps the upload's CSV format; the name follows the Settings
// pattern with today's date in the Settings zone.

const h = vi.hoisted(() => ({ spans: [] as unknown[], snapshots: 0, reviewArgs: [] as Record<string, unknown>[], originalArgs: [] as unknown[] }));
vi.mock("../merge-context", () => ({ inReviewSnapshot: async (fn: (tx: unknown) => unknown) => { h.snapshots++; return fn({ payPeriod: { findMany: async () => [] } }); } }));
vi.mock("../merge-review-run", () => ({
  loadMergeData: async () => ({}),
  computeReview: (a: Record<string, unknown>) => { h.reviewArgs.push(a); return { ok: true, match: { sheets: [] } }; },
}));
vi.mock("../merge-original", () => ({ buildOriginal: async (a: unknown) => { h.originalArgs.push(a); return { ok: true, bytes: new Uint8Array([9]), writes: [] }; } }));
vi.mock("../export-input-db", async () => {
  const { input: inp } = await import("./fixtures/export-input");
  return { loadExportInput: async (_tx: unknown, span: unknown) => { h.spans.push(span); return { ...inp(), zone: "America/Chicago" }; } };
});

import { runExport, contentDisposition, CSV_MIME, XLSX_MIME } from "../merge-export-run";
import { exportYearXlsx } from "../export-xlsx";
import { buildPrintedYear } from "../print-month-model";
import { detectCsvFormat } from "../merge-file-read";

const NOW = new Date("2026-12-01T03:00:00Z"); // November 30 in Chicago
const csvUpload = new TextEncoder().encode("DATE;DAY;AA\n2026-01-02;Fri;ORL\n");

describe("runExport", () => {
  it("a CSV upload gets a CSV in its own format, named by the Settings pattern and the zone's date", async () => {
    const r = await runExport({ fileName: "MD schedule.csv", bytes: csvUpload, range: { start: "2026-01-02", end: "2026-01-03" }, settings: MERGE_SETTINGS_DEFAULTS }, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(r).toMatchObject({ name: "MD schedule merged 2026-11-30.csv", mime: CSV_MIME });
    expect(detectCsvFormat(r.bytes)).toMatchObject({ delimiter: ";", lineEnding: "\n", trailingNewline: true });
    expect(h.snapshots).toBeGreaterThan(0);
  });
  it("an Excel upload gets YoSched's Excel layout for the whole months", async () => {
    const xlsx = await exportYearXlsx(buildPrintedYear(input(), 2026, NOW).slice(0, 1));
    const r = await runExport({ fileName: "MD.xlsx", bytes: xlsx, range: { start: "2026-01-02", end: "2026-01-03" }, settings: MERGE_SETTINGS_DEFAULTS }, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(r).toMatchObject({ name: "MD merged 2026-11-30.xlsx", mime: XLSX_MIME });
    expect(h.spans.at(-1)).toEqual({ start: "2026-01-01", end: "2026-02-01" }); // the month plus its possible spill day
  });
  it("a file the reader refuses is refused", async () => {
    const r = await runExport({ fileName: "x.xlsx", bytes: new Uint8Array([1, 2, 3]), range: { start: "2026-01-02", end: "2026-01-03" }, settings: MERGE_SETTINGS_DEFAULTS }, NOW);
    expect(r).toMatchObject({ ok: false, status: 400 });
  });
});

describe("runExport, the original layout (6b-2a)", () => {
  it("matches with the review's own column and date-column choices, and keeps the upload's kind", async () => {
    const r = await runExport({
      fileName: "MD schedule.csv", bytes: csvUpload, range: { start: "2026-01-02", end: "2026-01-03" },
      settings: { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" }, fileId: "f1",
      columns: { AA: { kind: "staff", staffId: "a" } }, dateCols: { "MD schedule": 0 },
    }, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(r).toMatchObject({ name: "MD schedule merged 2026-11-30.csv", mime: CSV_MIME });
    expect(h.reviewArgs.at(-1)).toMatchObject({ fileId: "f1", columns: { AA: { kind: "staff", staffId: "a" } }, dateCols: { "MD schedule": 0 } });
    expect(h.originalArgs).toHaveLength(1);
  });
});

describe("contentDisposition", () => {
  it("a plain fallback and the exact UTF-8 name", () => {
    expect(contentDisposition('Zoë "MD" merged.xlsx')).toBe(`attachment; filename="Zo_ _MD_ merged.xlsx"; filename*=UTF-8''Zo%C3%AB%20%22MD%22%20merged.xlsx`);
  });
});
