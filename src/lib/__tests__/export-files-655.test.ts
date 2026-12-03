import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ExcelJS from "exceljs";
import { buildExportFiles } from "../export-year-files";
import { runExport, runYearExport, type ExportEnv } from "../save-export";
import { scopeMonths } from "../export-scope";
import { input, NOW } from "./fixtures/export-input";

// Card #655: build only the chosen format for the chosen months; download only those files;
// a run that went stale while the files were built starts nothing.

const fonts = {
  regular: new Uint8Array(readFileSync(join(__dirname, "../../../public/fonts/ArchivoNarrow-Regular.ttf"))),
  bold: new Uint8Array(readFileSync(join(__dirname, "../../../public/fonts/ArchivoNarrow-Bold.ttf"))),
};
const pages = (pdf: Uint8Array) => new TextDecoder("latin1").decode(pdf).match(/\/Type \/Page\b/g)?.length;

describe("buildExportFiles (card #655)", () => {
  const months = scopeMonths({ kind: "range", from: { year: 2026, month: 10 }, to: { year: 2027, month: 1 } });

  it("Excel only: no PDF, and the fonts are never loaded", async () => {
    let loads = 0;
    const out = await buildExportFiles(input(), months, NOW, async () => { loads++; return fonts; }, "xlsx");
    expect(loads).toBe(0);
    expect(out.pdf).toBeUndefined();
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(out.xlsx as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["NOV 2026", "DEC 2026", "JAN 2027", "FEB 2027"]);
  });

  it("PDF only: no workbook, one page per month", async () => {
    const out = await buildExportFiles(input(), months, NOW, async () => fonts, "pdf", { compress: false });
    expect(out.xlsx).toBeUndefined();
    expect(pages(out.pdf!)).toBe(4);
  });

  it("both: both files, same months", async () => {
    const out = await buildExportFiles(input(), [{ year: 2026, month: 11 }], NOW, async () => fonts, "both", { compress: false });
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(out.xlsx as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(["DEC 2026"]);
    expect(pages(out.pdf!)).toBe(1);
  });

  it("a font failure fails a PDF build before anything is built", async () => {
    await expect(buildExportFiles(input(), months, NOW, async () => { throw new Error("font 404"); }, "pdf")).rejects.toThrow(/font 404/);
  });
});

function env(): ExportEnv & { downloads: string[]; urls: number } {
  const e = {
    downloads: [] as string[],
    urls: 0,
    createObjectURL: () => `blob:${++e.urls}`,
    revokeObjectURL: () => {},
    startDownload: (_u: string, name: string) => { e.downloads.push(name); },
  };
  return e;
}
const bytes = { xlsx: new Uint8Array([1]), pdf: new Uint8Array([2]) };

describe("runExport (card #655)", () => {
  it.each([
    ["xlsx", ["N.xlsx"], /^Download started: N\.xlsx\./],
    ["pdf", ["N.pdf"], /^Download started: N\.pdf\./],
    ["both", ["N.xlsx", "N.pdf"], /^Downloads started: N\.xlsx and N\.pdf\./],
  ] as const)("%s downloads only its files and names them", async (format, names, msg) => {
    const e = env();
    const r = await runExport("N", async () => bytes, e, format);
    expect(e.downloads).toEqual(names);
    expect(r.kind).toBe("downloads");
    expect(r.message).toMatch(msg);
    expect(r.retry.map((x) => x.name)).toEqual(names);
  });

  it("a missing file for the format fails with nothing downloaded", async () => {
    const e = env();
    const r = await runExport("N", async () => ({ xlsx: bytes.xlsx }), e, "both");
    expect(r.kind).toBe("failed");
    expect(e.downloads).toEqual([]);
    expect(e.urls).toBe(0);
  });

  it("a run that went stale during the build starts no download and makes no object URL", async () => {
    let stale = false;
    const e = env();
    const r = await runExport("N", async () => { stale = true; return bytes; }, e, "both", () => stale);
    expect(r.kind).toBe("cancelled");
    expect(e.downloads).toEqual([]);
    expect(e.urls).toBe(0);
  });

  it("the year runner takes the same stale check", async () => {
    let stale = false;
    const e = env();
    const r = await runYearExport("N", async () => { stale = true; return bytes; }, e, () => stale);
    expect(r.kind).toBe("cancelled");
    expect(e.downloads).toEqual([]);
  });
});
