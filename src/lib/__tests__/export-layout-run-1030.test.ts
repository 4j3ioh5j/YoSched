import { describe, it, expect, vi, beforeEach } from "vitest";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";
import { input } from "./fixtures/export-input";

// Card #1030 S2: Export's own layout choice wins over Settings' outputFormat; absent (a page from before S2),
// the setting decides as before. The result says which layout was written (the route's X-Export-Layout).

const h = vi.hoisted(() => ({ originalArgs: [] as unknown[] }));
vi.mock("../merge-context", () => ({ inReviewSnapshot: async (fn: (tx: unknown) => unknown) => fn({ payPeriod: { findMany: async () => [] } }) }));
vi.mock("../merge-review-run", () => ({
  loadMergeData: async () => ({}),
  NOTHING_COMPARED: "Nothing was compared yet.",
  computeReview: () => ({ ok: true, match: { sheets: [], datesSeen: ["2026-01-02"], staffCells: new Map() }, initials: ["AA"] }),
}));
vi.mock("../merge-original", () => ({ buildOriginal: async (a: unknown) => { h.originalArgs.push(a); return { ok: true, bytes: new Uint8Array([9]), writes: [] }; } }));
vi.mock("../export-input-db", async () => {
  const { input: inp } = await import("./fixtures/export-input");
  return { loadExportInput: async () => ({ ...inp(), zone: "America/Chicago" }) };
});

import { runExport } from "../merge-export-run";
import { exportYearXlsx } from "../export-xlsx";
import { buildPrintedYear } from "../print-month-model";

const NOW = new Date("2026-12-01T03:00:00Z");
const range = { start: "2026-01-02", end: "2026-01-03" };
beforeEach(() => { h.originalArgs = []; });

async function xlsx() { return exportYearXlsx(buildPrintedYear(input(), 2026, NOW).slice(0, 1)); }

describe("runExport layout (card #1030 S2)", () => {
  it("layout original beats outputFormat yosched", async () => {
    const r = await runExport({ fileName: "MD.xlsx", bytes: await xlsx(), range, settings: { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "yosched" }, fileId: "f1", layout: "original" }, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(r.layout).toBe("original");
    expect(h.originalArgs).toHaveLength(1);
    expect(r.sent?.layout).toBe("original");
  });
  it("layout yosched beats outputFormat original", async () => {
    const r = await runExport({ fileName: "MD.xlsx", bytes: await xlsx(), range, settings: { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" }, fileId: "f1", layout: "yosched" }, NOW);
    if (!r.ok) throw new Error(r.error);
    expect(r.layout).toBe("yosched");
    expect(h.originalArgs).toHaveLength(0);
  });
  it("no layout (a page from before S2): the setting decides, both ways", async () => {
    const a = await runExport({ fileName: "MD.xlsx", bytes: await xlsx(), range, settings: { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "original" }, fileId: "f1" }, NOW);
    if (!a.ok) throw new Error(a.error);
    expect(a.layout).toBe("original");
    const b = await runExport({ fileName: "MD.xlsx", bytes: await xlsx(), range, settings: { ...MERGE_SETTINGS_DEFAULTS, outputFormat: "yosched" }, fileId: "f1", layout: null }, NOW);
    if (!b.ok) throw new Error(b.error);
    expect(b.layout).toBe("yosched");
  });
});
