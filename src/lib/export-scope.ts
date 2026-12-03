// Card #655: what an export covers (one month, a whole year, or a range of whole months)
// and which files it saves (Excel, PDF or both). Pure: shared by the dialog, the grid and
// the /api/versions/ensure route, whose month cap is EXPORT_RANGE_MAX.

import type { YearMonth } from "./auto-version";

/** The most months one export (and its version save) may cover. */
export const EXPORT_RANGE_MAX = 24;

export const EXPORT_FORMATS = ["xlsx", "pdf", "both"] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];
export type ExportFileKind = "xlsx" | "pdf";

/** A stored or sent value → format. Unknown (junk, an old browser) is "both", today's behavior. */
export function parseExportFormat(v: unknown): ExportFormat {
  return typeof v === "string" && (EXPORT_FORMATS as readonly string[]).includes(v) ? (v as ExportFormat) : "both";
}

/** The files a format saves, Excel first. */
export function formatFiles(format: ExportFormat): ExportFileKind[] {
  return format === "xlsx" ? ["xlsx"] : format === "pdf" ? ["pdf"] : ["xlsx", "pdf"];
}

export type ExportScope =
  | { kind: "month"; year: number; month: number }
  | { kind: "year"; year: number }
  | { kind: "range"; from: YearMonth; to: YearMonth };

export const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"] as const;

const goodYear = (y: number) => Number.isInteger(y) && y >= 1900 && y <= 2999;
const goodMonth = (m: number) => Number.isInteger(m) && m >= 0 && m <= 11;
const goodYm = (ym: YearMonth) => goodYear(ym.year) && goodMonth(ym.month);
const index = (ym: YearMonth) => ym.year * 12 + ym.month;

/** null when the scope can be exported, else a short reason. */
export function scopeError(scope: ExportScope): string | null {
  if (scope.kind === "year") return goodYear(scope.year) ? null : "Choose a year from 1900 to 2999.";
  if (scope.kind === "month") return goodYm(scope) ? null : "Choose a month and a year from 1900 to 2999.";
  if (!goodYm(scope.from) || !goodYm(scope.to)) return "Choose months in years 1900 to 2999.";
  const n = index(scope.to) - index(scope.from) + 1;
  if (n < 1) return "The last month must not be before the first month.";
  if (n > EXPORT_RANGE_MAX) return `Choose at most ${EXPORT_RANGE_MAX} months.`;
  return null;
}

/** The scope's months in order; none when scopeError is set. */
export function scopeMonths(scope: ExportScope): YearMonth[] {
  if (scopeError(scope)) return [];
  if (scope.kind === "month") return [{ year: scope.year, month: scope.month }];
  if (scope.kind === "year") return Array.from({ length: 12 }, (_, month) => ({ year: scope.year, month }));
  const first = index(scope.from);
  return Array.from({ length: index(scope.to) - first + 1 }, (_, i) => ({ year: Math.floor((first + i) / 12), month: (first + i) % 12 }));
}

const monthLabel = (ym: YearMonth) => `${MONTH_NAMES[ym.month]} ${ym.year}`;

/** "2026", "December 2026" or "March 2026 to August 2026" (the automatic version's comment). */
export function scopeLabel(scope: ExportScope): string {
  if (scope.kind === "year") return String(scope.year);
  if (scope.kind === "month") return monthLabel(scope);
  return `${monthLabel(scope.from)} to ${monthLabel(scope.to)}`;
}
