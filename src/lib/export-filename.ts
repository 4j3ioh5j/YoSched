// Card #299: the year export's base file name. The Settings template (exportFileName,
// null = the built-in default) has {YEAR} filled in; the dialog lets the user edit the
// result. One rule set for the setting and the dialog, safe on Windows, macOS and Linux.

import type { ExportScope } from "./export-scope";

export const DEFAULT_EXPORT_FILE_NAME = "SCHEDULE_{YEAR}";
export const EXPORT_FILE_NAME_MAX = 100;

export function resolveExportFileName(template: string | null | undefined, year: number): string {
  const t = template && template.trim() ? template.trim() : DEFAULT_EXPORT_FILE_NAME;
  return t.replaceAll("{YEAR}", String(year));
}

/** null when the name is usable as a base file name, else a short reason. */
export function exportFileNameError(name: string): string | null {
  if (name.length === 0) return "Enter a file name.";
  if (name.length > EXPORT_FILE_NAME_MAX) return `Use at most ${EXPORT_FILE_NAME_MAX} characters.`;
  if (/[\\/:*?"<>|\u0000-\u001f\u007f]/.test(name)) return 'Leave out \\ / : * ? " < > | and control characters.';
  if (/^[. ]|[. ]$/.test(name)) return "Do not start or end with a dot or a space.";
  return null;
}

/** Years to offer: those with data plus the current one, newest first. */
export function exportYearChoices(isoDates: readonly string[], currentYear: number): number[] {
  const years = new Set<number>([currentYear]);
  for (const d of isoDates) {
    const y = Number(d.slice(0, 4));
    if (Number.isInteger(y) && y > 1900 && y < 3000) years.add(y);
  }
  return [...years].sort((a, b) => b - a);
}

/** The dialog's name: it follows the year until the user types a name of their own. */
export type ExportNameState = { year: number; name: string; edited: boolean };

export function initExportName(template: string | null | undefined, year: number): ExportNameState {
  return { year, name: resolveExportFileName(template, year), edited: false };
}

export function exportNameSetYear(s: ExportNameState, template: string | null | undefined, year: number): ExportNameState {
  return s.edited ? { ...s, year } : { year, name: resolveExportFileName(template, year), edited: false };
}

/** An emptied field follows the year again. */
export function exportNameEdit(s: ExportNameState, name: string): ExportNameState {
  return { ...s, name, edited: name !== "" };
}

// Card #655: a month and a range of months have their own templates beside the year's.
// {MONTH} is two digits; {FROM} and {TO} are YYYY-MM; in a range {YEAR} is the first year.
export const DEFAULT_EXPORT_FILE_NAME_MONTH = "SCHEDULE_{YEAR}-{MONTH}";
export const DEFAULT_EXPORT_FILE_NAME_RANGE = "SCHEDULE_{FROM}_to_{TO}";

/** The Settings templates; null or blank = the built-in default for that kind. */
export type ExportNameTemplates = { year: string | null; month: string | null; range: string | null };

const DEFAULTS: Record<ExportScope["kind"], string> = {
  year: DEFAULT_EXPORT_FILE_NAME,
  month: DEFAULT_EXPORT_FILE_NAME_MONTH,
  range: DEFAULT_EXPORT_FILE_NAME_RANGE,
};
const two = (n: number) => String(n + 1).padStart(2, "0");
const ymText = (ym: { year: number; month: number }) => `${ym.year}-${two(ym.month)}`;

function fill(template: string | null | undefined, kind: ExportScope["kind"], tokens: Record<string, string>): string {
  let t = template && template.trim() ? template.trim() : DEFAULTS[kind];
  for (const [k, v] of Object.entries(tokens)) t = t.replaceAll(`{${k}}`, v);
  return t;
}

export function resolveScopeFileName(templates: ExportNameTemplates, scope: ExportScope): string {
  if (scope.kind === "year") return fill(templates.year, "year", { YEAR: String(scope.year) });
  if (scope.kind === "month") return fill(templates.month, "month", { YEAR: String(scope.year), MONTH: two(scope.month) });
  return fill(templates.range, "range", { FROM: ymText(scope.from), TO: ymText(scope.to), YEAR: String(scope.from.year) });
}

/** The dialog's name follows the scope until the user types a name of their own. */
export type ScopeNameState = { name: string; edited: boolean };

export function nameForScope(s: ScopeNameState, templates: ExportNameTemplates, scope: ExportScope): ScopeNameState {
  return s.edited ? s : { name: resolveScopeFileName(templates, scope), edited: false };
}

const SAMPLE: Record<ExportScope["kind"], ExportScope> = {
  year: { kind: "year", year: 2026 },
  month: { kind: "month", year: 2026, month: 0 },
  range: { kind: "range", from: { year: 2026, month: 0 }, to: { year: 2026, month: 11 } },
};

/** A template (already trimmed, non-empty) is valid when, filled with sample values, it is a usable file name. */
export function exportTemplateError(kind: ExportScope["kind"], template: string): string | null {
  return exportFileNameError(resolveScopeFileName({ year: template, month: template, range: template }, SAMPLE[kind]));
}
