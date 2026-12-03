// Card #299: build both year-export files from ONE frozen snapshot and ONE timestamp.
// The fonts load first, so a missing font fails the whole export before anything is built.

import { buildPrintedMonth, type ExportScheduleInput } from "./print-month-model";
import { exportYearXlsx } from "./export-xlsx";
import { exportYearPdf } from "./export-pdf";
import type { ExportBytes } from "./save-export";
import { pdfFontById } from "./pdf-fonts";
import { yearMonths, type YearMonth } from "./auto-version";
import type { ExportFormat } from "./export-scope";

/** `family` names the font in the PDF (card #477); absent → "ArchivoNarrow", as before. */
export type PdfFonts = { regular: Uint8Array; bold: Uint8Array; family?: string };

/** Card #655: the files of one format, for any list of months; a file not asked for is absent. */
export type ExportFiles = { xlsx?: Uint8Array; pdf?: Uint8Array };

/** Card #655: build only the chosen format, for the listed months in order, from ONE frozen
 *  snapshot and ONE timestamp. The fonts load first, and only when a PDF is wanted. */
export async function buildExportFiles(
  input: ExportScheduleInput,
  months: readonly YearMonth[],
  now: Date,
  loadFonts: () => Promise<PdfFonts>,
  format: ExportFormat,
  pdfOpts: { compress?: boolean } = {},
): Promise<ExportFiles> {
  const wantPdf = format !== "xlsx";
  const fonts = wantPdf ? await loadFonts() : null;
  const printed = months.map(({ year, month }) => buildPrintedMonth(input, year, month, now));
  const out: ExportFiles = {};
  if (format !== "pdf") out.xlsx = await exportYearXlsx(printed);
  if (fonts) out.pdf = await exportYearPdf(printed, fonts, pdfOpts);
  return out;
}

export async function buildYearExportFiles(
  input: ExportScheduleInput,
  year: number,
  now: Date,
  loadFonts: () => Promise<PdfFonts>,
  pdfOpts: { compress?: boolean } = {},
): Promise<ExportBytes> {
  const { xlsx, pdf } = await buildExportFiles(input, yearMonths(year), now, loadFonts, "both", pdfOpts);
  return { xlsx: xlsx!, pdf: pdf! };
}

/** The browser's font loader: the Settings PDF font's bundled TTFs (public/fonts; card #477).
 *  An unknown or missing id loads the default font. */
export async function fetchPdfFonts(basePath = "", fontId?: unknown): Promise<PdfFonts> {
  const font = pdfFontById(fontId);
  const get = async (file: string) => {
    const res = await fetch(`${basePath}/fonts/${file}`);
    if (!res.ok) throw new Error(`could not load the PDF font (${res.status})`);
    return new Uint8Array(await res.arrayBuffer());
  };
  const [regular, bold] = await Promise.all([get(font.regular), get(font.bold)]);
  return { regular, bold, family: font.family };
}
