/**
 * Card #611 slice 3: Settings › File merge. Every choice the schedule-file merge makes that a
 * department could want differently lives here as a Setting (never hard-coded). Pure: no
 * database, no React. The stored row is read with mergeSettingsFromRow (tolerant: a value that
 * is no longer valid falls back to its default); a save is checked with parseMergeSettings
 * (strict: a whole set, every field, nothing unknown).
 */
import { DATE_COLUMN_FORMATS, isDateColumnFormat, type DateColumnFormat } from "./print-layout";
import { DEFAULT_READ_LIMITS, type ReadLimits } from "./merge-file-read";
import { defaultMatchSettings, type MatchSettings } from "./merge-file-match";
import { exportFileNameError } from "./export-filename";
import type { DiffClass } from "./merge-file-diff";

export const MERGE_RANGE_RULES = ["this-month", "next-month", "next-pay-period", "days"] as const;
export type MergeRangeRule = (typeof MERGE_RANGE_RULES)[number];
export const MERGE_PICKS = ["ask", "yosched", "file"] as const;
export type MergePick = (typeof MERGE_PICKS)[number];
export const MERGE_BLANK_EXPORT = ["fill", "leave"] as const;
export const MERGE_STAFF_KEYS = ["initials", "name"] as const;
export const MERGE_DAY_COLUMN = ["auto", "none"] as const;
export const MERGE_OUTPUT_FORMATS = ["yosched", "original"] as const;
export const MERGE_HARD_RULE_MODES = ["warn", "block"] as const;
/** Card #648 slice 6: a waiting file value is ignored until approved, or a soft preference. */
export const MERGE_FILE_PROPOSAL_MODES = ["ignore", "prefer"] as const;
/** Permissions a merge may ALSO require. Schedule editing is always required on top of them,
 *  so this can only narrow who may merge, never widen it. */
export const MERGE_EXTRA_PERMISSIONS = ["schedule:auto", "settings:edit", "data:backup"] as const;
export type MergeExtraPermission = (typeof MERGE_EXTRA_PERMISSIONS)[number];

export type MergeSettings = {
  rangeRule: MergeRangeRule;
  rangeDays: number;
  pickYoschedOnly: MergePick;
  pickFileOnly: MergePick;
  pickConflict: MergePick;
  pickFirstSync: MergePick;
  exportBlankCells: (typeof MERGE_BLANK_EXPORT)[number];
  staffMatchKey: (typeof MERGE_STAFF_KEYS)[number];
  /** Empty = the export's own header. */
  dateHeaders: string[];
  dayHeaders: string[];
  /** Empty = the Date Columns setting's format. */
  dateFormats: DateColumnFormat[];
  dayColumn: (typeof MERGE_DAY_COLUMN)[number];
  /** null = the export's own sheet names. Tokens {MON} {MONTH} {YYYY} {MM} {M}. */
  sheetNamePattern: string | null;
  headerSearchRows: number;
  outputFormat: (typeof MERGE_OUTPUT_FORMATS)[number];
  /** Tokens {original} {date}. */
  fileNamePattern: string;
  maxUploadMb: number;
  maxUnzippedMb: number;
  maxSheets: number;
  maxRows: number;
  maxCells: number;
  historyDays: number;
  fileDays: number;
  hardRuleMode: (typeof MERGE_HARD_RULE_MODES)[number];
  extraPermission: MergeExtraPermission | null;
  /** Card #631: whether each person's own column is imported (one switch for all of them). */
  importStaffColumns: boolean;
  /** Card #631: the dedicated columns (shift type ids) NOT imported. An exclusion list, so a new
   *  dedicated column is imported until someone unticks it; an id no longer in use narrows nothing. */
  skipDedicatedIds: string[];
  /** Card #628: the characters, besides spaces, between names in a list cell ("PN:CW"). */
  nameSeparators: string;
  /** Card #640: whether the review asks who a name it can't read in a LIST column is. Off: list
   *  columns (never merged) only show their differences. Dedicated columns always ask. */
  askListNames: boolean;
  /** Card #648 slice 6: "prefer" makes each file value waiting on the schedule a soft preference of
   *  the auto-scheduler (never a request); "ignore" (default) leaves it alone until approved. */
  fileProposalMode: (typeof MERGE_FILE_PROPOSAL_MODES)[number];
  /** Card #1029: whether a spreadsheet macro may reach the merge with a connector key. Off by default
   *  (fail closed); off refuses every key at use without deleting any. */
  connectorEnabled: boolean;
  /** Card #1029: the longest a new connector key lasts, in days. */
  connectorKeyDays: number;
  /** Card #1029 S2: the hours a workbook sent from a spreadsheet is kept for its person's Merge with a file. */
  connectorFileHours: number;
  /** Card #1029 S3: the longest a key that may also Get lasts, in days (a shorter cap than a send key's). */
  connectorGetKeyDays: number;
  /** Card #1029 S3: the minutes a prepared "Get from YoSched" list can be read. */
  connectorWritesMinutes: number;
};

const MB = 1024 * 1024;
const DEFAULT_MATCH = defaultMatchSettings(DATE_COLUMN_FORMATS[0]);

export const MERGE_SETTINGS_DEFAULTS: MergeSettings = {
  rangeRule: "next-month",
  rangeDays: 28,
  pickYoschedOnly: "yosched",
  pickFileOnly: "file",
  pickConflict: "ask",
  pickFirstSync: "ask",
  exportBlankCells: "fill",
  staffMatchKey: DEFAULT_MATCH.staffMatchKey,
  dateHeaders: [],
  dayHeaders: [],
  dateFormats: [],
  dayColumn: "auto",
  sheetNamePattern: null,
  headerSearchRows: DEFAULT_MATCH.headerSearchRows,
  outputFormat: "yosched",
  fileNamePattern: "{original} merged {date}",
  maxUploadMb: DEFAULT_READ_LIMITS.maxBytes / MB,
  maxUnzippedMb: DEFAULT_READ_LIMITS.maxUnzippedBytes / MB,
  maxSheets: DEFAULT_READ_LIMITS.maxSheets,
  maxRows: DEFAULT_READ_LIMITS.maxRows,
  maxCells: DEFAULT_READ_LIMITS.maxCells,
  historyDays: 365,
  fileDays: 30,
  hardRuleMode: "warn",
  extraPermission: null,
  importStaffColumns: true,
  skipDedicatedIds: [],
  nameSeparators: ",",
  askListNames: false,
  fileProposalMode: "ignore",
  connectorEnabled: false,
  connectorKeyDays: 90,
  connectorFileHours: 24,
  connectorGetKeyDays: 7,
  connectorWritesMinutes: 60,
};

/** [min, max] of each whole-number setting. The caps' upper bounds keep the server's memory safe. */
export const MERGE_BOUNDS = {
  rangeDays: [1, 366],
  headerSearchRows: [1, 50],
  maxUploadMb: [1, 50],
  maxUnzippedMb: [1, 500],
  maxSheets: [1, 200],
  maxRows: [31, 20_000],
  maxCells: [1_000, 5_000_000],
  historyDays: [1, 3650],
  fileDays: [1, 3650],
  connectorKeyDays: [1, 365],
  connectorFileHours: [1, 168],
  connectorGetKeyDays: [1, 30],
  connectorWritesMinutes: [5, 1440],
} as const satisfies Record<string, readonly [number, number]>;
type BoundKey = keyof typeof MERGE_BOUNDS;

export const NUMBER_LABELS: Record<BoundKey, string> = {
  rangeDays: "The number of days in the date range",
  headerSearchRows: "The rows searched for the header",
  maxUploadMb: "The largest file (MB)",
  maxUnzippedMb: "The largest unpacked workbook (MB)",
  maxSheets: "The most sheets",
  maxRows: "The most rows per sheet",
  maxCells: "The most cells",
  historyDays: "The days import history is kept",
  fileDays: "The days exported files are kept",
  connectorKeyDays: "The days a connector key lasts",
  connectorFileHours: "The hours a sent workbook is kept",
  connectorGetKeyDays: "The days a key with Get lasts",
  connectorWritesMinutes: "The minutes a prepared Get waits",
};

export const HEADER_NAME_MAX = 60;
export const HEADER_LIST_MAX = 20;
export const PATTERN_MAX = 60;
export const SKIP_IDS_MAX = 200;
export const SKIP_ID_LEN_MAX = 64;
export const NAME_SEPARATORS_MAX = 8;
const SHEET_MONTH_TOKENS = ["{MON}", "{MONTH}", "{MM}", "{M}"];

const KEYS = Object.keys(MERGE_SETTINGS_DEFAULTS) as (keyof MergeSettings)[];
const oneOf = <T extends string>(list: readonly T[], v: unknown): v is T => typeof v === "string" && (list as readonly string[]).includes(v);
const whole = (k: BoundKey, v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= MERGE_BOUNDS[k][0] && v <= MERGE_BOUNDS[k][1];

/** Trimmed, no blanks, no repeats (case-insensitive); null when it is not a list of text. */
function headerList(v: unknown): string[] | null {
  if (!Array.isArray(v) || v.length > HEADER_LIST_MAX * 2) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const x of v) {
    if (typeof x !== "string") return null;
    const t = x.trim().replace(/\s+/g, " ");
    if (!t) continue;
    if (t.length > HEADER_NAME_MAX) return null;
    const key = t.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out.length > HEADER_LIST_MAX ? null : out;
}

function sheetPatternError(v: string): string | null {
  if (v.length === 0 || v.length > PATTERN_MAX) return `The sheet name pattern must be 1 to ${PATTERN_MAX} characters.`;
  if (!SHEET_MONTH_TOKENS.some((t) => v.includes(t))) return "The sheet name pattern needs a month: {MON}, {MONTH}, {MM} or {M}.";
  return null;
}

function fileNamePatternError(v: string): string | null {
  if (v.length > PATTERN_MAX) return `The new file name pattern must be at most ${PATTERN_MAX} characters.`;
  if (!v.includes("{original}") && !v.includes("{date}")) return "The new file name pattern needs {original} or {date}, so each exported file gets its own name.";
  const why = exportFileNameError(v.replaceAll("{original}", "x").replaceAll("{date}", "2026-01-01"));
  return why ? `The new file name pattern: ${why}` : null;
}

/** One field: its checked value, or an error in words. */
function checkField(k: keyof MergeSettings, v: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
  const bad = (error: string) => ({ ok: false as const, error });
  switch (k) {
    case "rangeRule": return oneOf(MERGE_RANGE_RULES, v) ? { ok: true, value: v } : bad("Choose a default date range.");
    case "pickYoschedOnly": case "pickFileOnly": case "pickConflict": case "pickFirstSync":
      return oneOf(MERGE_PICKS, v) ? { ok: true, value: v } : bad("Each default pick is ask, YoSched or the file.");
    case "exportBlankCells": return oneOf(MERGE_BLANK_EXPORT, v) ? { ok: true, value: v } : bad("Choose what blank file cells get on export.");
    case "staffMatchKey": return oneOf(MERGE_STAFF_KEYS, v) ? { ok: true, value: v } : bad("Staff headers are matched by initials or by name.");
    case "dayColumn": return oneOf(MERGE_DAY_COLUMN, v) ? { ok: true, value: v } : bad("Choose whether the file has a day column.");
    case "outputFormat": return oneOf(MERGE_OUTPUT_FORMATS, v) ? { ok: true, value: v } : bad("Choose YoSched's format or the original file's format.");
    case "hardRuleMode": return oneOf(MERGE_HARD_RULE_MODES, v) ? { ok: true, value: v } : bad("A broken hard rule either warns or blocks.");
    case "extraPermission": return v === null || oneOf(MERGE_EXTRA_PERMISSIONS, v) ? { ok: true, value: v } : bad("Choose who may import from the list.");
    case "dateHeaders": case "dayHeaders": {
      const list = headerList(v);
      return list ? { ok: true, value: list } : bad(`Header names are text, at most ${HEADER_NAME_MAX} characters each and ${HEADER_LIST_MAX} in all.`);
    }
    case "fileProposalMode": return oneOf(MERGE_FILE_PROPOSAL_MODES, v) ? { ok: true, value: v } : bad("Choose what a file value waiting on the schedule does.");
    case "askListNames": return typeof v === "boolean" ? { ok: true, value: v } : bad("Choose whether to ask about names in list columns.");
    case "importStaffColumns": return typeof v === "boolean" ? { ok: true, value: v } : bad("Choose whether staff columns are imported.");
    case "connectorEnabled": return typeof v === "boolean" ? { ok: true, value: v } : bad("Choose whether the spreadsheet connector is on.");
    case "skipDedicatedIds": {
      if (!Array.isArray(v) || v.length > SKIP_IDS_MAX || !v.every((x) => typeof x === "string" && x.length > 0 && x.length <= SKIP_ID_LEN_MAX)) return bad("Choose the imported columns from the list.");
      return { ok: true, value: [...new Set(v as string[])] };
    }
    case "nameSeparators": {
      if (typeof v !== "string" || [...v].length > NAME_SEPARATORS_MAX || /[\p{L}\p{N}\s]/u.test(v)) return bad(`Use up to ${NAME_SEPARATORS_MAX} punctuation characters between names (no letters, digits or spaces).`);
      return { ok: true, value: [...new Set([...v])].join("") };
    }
    case "dateFormats": {
      if (!Array.isArray(v) || !v.every(isDateColumnFormat)) return bad("Choose date formats from the list.");
      return { ok: true, value: [...new Set(v)] };
    }
    case "sheetNamePattern": {
      if (v === null) return { ok: true, value: null };
      if (typeof v !== "string") return bad("The sheet name pattern is text.");
      const t = v.trim();
      const why = sheetPatternError(t);
      return why ? bad(why) : { ok: true, value: t };
    }
    case "fileNamePattern": {
      if (typeof v !== "string") return bad("The new file name pattern is text.");
      const t = v.trim();
      const why = fileNamePatternError(t);
      return why ? bad(why) : { ok: true, value: t };
    }
    default: {
      const b = k as BoundKey;
      const [lo, hi] = MERGE_BOUNDS[b];
      return whole(b, v) ? { ok: true, value: v } : bad(`${NUMBER_LABELS[b]} must be a whole number from ${lo} to ${hi}.`);
    }
  }
}

/** A save: the whole set, every field present and valid, nothing unknown. */
export function parseMergeSettings(body: unknown): { ok: true; value: MergeSettings } | { ok: false; error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "Send the File import settings." };
  const b = body as Record<string, unknown>;
  const unknown = Object.keys(b).filter((k) => !(KEYS as string[]).includes(k));
  if (unknown.length) return { ok: false, error: `Unknown setting: ${unknown.join(", ")}.` };
  const out: Record<string, unknown> = {};
  for (const k of KEYS) {
    if (!(k in b)) return { ok: false, error: `A setting is missing (${k}). Reload the page and try again.` };
    const r = checkField(k, b[k]);
    if (!r.ok) return r;
    out[k] = r.value;
  }
  const value = out as MergeSettings;
  if (value.maxUnzippedMb < value.maxUploadMb) return { ok: false, error: "The largest unpacked workbook can't be smaller than the largest file." };
  return { ok: true, value };
}

/** The stored row (or none yet): each field that is no longer valid falls back to its default. */
export function mergeSettingsFromRow(row: Record<string, unknown> | null | undefined): MergeSettings {
  const out: Record<string, unknown> = { ...MERGE_SETTINGS_DEFAULTS };
  if (!row) return out as MergeSettings;
  for (const k of KEYS) {
    if (!(k in row)) continue;
    const v = k === "dateFormats" && Array.isArray(row[k]) ? (row[k] as unknown[]).filter(isDateColumnFormat) : row[k];
    const r = checkField(k, v);
    if (r.ok) out[k] = r.value;
  }
  const s = out as MergeSettings;
  if (s.maxUnzippedMb < s.maxUploadMb) s.maxUnzippedMb = Math.max(s.maxUploadMb, MERGE_SETTINGS_DEFAULTS.maxUnzippedMb);
  return s;
}

/** Card #842 (review #5771): the settings that read a file YoSched wrote in its own layout. The
 *  department's settings for reading its files (headers, date formats, sheet names, how people are
 *  named, list separators) describe their files, not YoSched's; every other setting is kept. */
export function ownLayoutReadSettings(s: MergeSettings): MergeSettings {
  const d = MERGE_SETTINGS_DEFAULTS;
  return {
    ...s,
    staffMatchKey: d.staffMatchKey,
    dateHeaders: [...d.dateHeaders],
    dayHeaders: [...d.dayHeaders],
    dateFormats: [...d.dateFormats],
    dayColumn: d.dayColumn,
    sheetNamePattern: d.sheetNamePattern,
    headerSearchRows: d.headerSearchRows,
    nameSeparators: d.nameSeparators,
  };
}

/** What the matcher (slice 1) is given. Empty lists and null mean the export's own. */
export function matchSettingsFrom(s: MergeSettings, dateColumnFormat: DateColumnFormat): MatchSettings {
  const d = defaultMatchSettings(dateColumnFormat);
  return {
    staffMatchKey: s.staffMatchKey,
    dateHeaders: s.dateHeaders.length ? [...s.dateHeaders] : d.dateHeaders,
    dayHeaders: s.dayColumn === "none" ? [] : s.dayHeaders.length ? [...s.dayHeaders] : d.dayHeaders,
    dateColumnFormats: s.dateFormats.length ? [...s.dateFormats] : d.dateColumnFormats,
    sheetNamePattern: s.sheetNamePattern ?? d.sheetNamePattern,
    headerSearchRows: s.headerSearchRows,
    nameSeparators: s.nameSeparators,
    askListNames: s.askListNames,
  };
}

/** Card #628: every header the matcher reads as a column of its own, not a person: the dedicated
 *  columns' codes, the list and count columns' labels (a blank count label is "#"), and the date
 *  and day headers in effect (the defaults when none are set; no day headers without a day column). */
export function columnHeadersFrom(
  s: MergeSettings,
  cols: { dedicatedCodes: readonly string[]; aggLabels: readonly string[]; countLabels: readonly string[] },
): string[] {
  const d = DEFAULT_MATCH;
  return [
    ...cols.dedicatedCodes, ...cols.aggLabels, ...cols.countLabels.map((l) => l || "#"),
    ...(s.dateHeaders.length ? s.dateHeaders : d.dateHeaders),
    // No day column: the matcher reads no day header, so none is reserved (review #3759).
    ...(s.dayColumn === "none" ? [] : s.dayHeaders.length ? s.dayHeaders : d.dayHeaders),
  ];
}

export function readLimitsFrom(s: MergeSettings): ReadLimits {
  return { maxBytes: s.maxUploadMb * MB, maxUnzippedBytes: s.maxUnzippedMb * MB, maxSheets: s.maxSheets, maxRows: s.maxRows, maxCells: s.maxCells };
}

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (y: number, m0: number, d: number) => {
  const t = new Date(Date.UTC(y, m0, d));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
};

/** The default range on `today` (YYYY-MM-DD in the Settings time zone); null when there is no
 *  next pay period to offer (the screen says so, never a guess). */
export function defaultMergeRange(
  s: MergeSettings,
  today: string,
  periods: readonly { startDate: string; endDate: string }[],
): { start: string; end: string } | null {
  const y = Number(today.slice(0, 4));
  const m0 = Number(today.slice(5, 7)) - 1;
  const d = Number(today.slice(8, 10));
  switch (s.rangeRule) {
    case "this-month": return { start: iso(y, m0, 1), end: iso(y, m0 + 1, 0) };
    case "next-month": return { start: iso(y, m0 + 1, 1), end: iso(y, m0 + 2, 0) };
    case "days": return { start: today, end: iso(y, m0, d + s.rangeDays - 1) };
    case "next-pay-period": {
      const next = [...periods].sort((a, b) => a.startDate.localeCompare(b.startDate)).find((p) => p.startDate > today);
      return next ? { start: next.startDate, end: next.endDate } : null;
    }
  }
}

/** The new file's base name (no extension): the pattern with {original} and {date} filled. */
export function mergeFileName(pattern: string, originalName: string, date: string): string {
  const base = originalName.replace(/\.[^.]*$/, "").replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, "_");
  return pattern.replaceAll("{original}", base).replaceAll("{date}", date).trim();
}

/** Card #631: the switches the diff and the merged file's writer read. */
export function importsFrom(s: Pick<MergeSettings, "importStaffColumns" | "skipDedicatedIds">): { staff: boolean; skipDed: ReadonlySet<string> } {
  return { staff: s.importStaffColumns, skipDed: new Set(s.skipDedicatedIds) };
}

/** Card #631 (review #3716): what a review imported, so Apply refuses when the Settings changed
 *  after it (a newly imported column could otherwise move agreed values nobody saw). */
export function importKeyFor(s: Pick<MergeSettings, "importStaffColumns" | "skipDedicatedIds">, dedicatedIds: readonly string[]): string {
  const skip = new Set(s.skipDedicatedIds);
  return `staff:${s.importStaffColumns ? 1 : 0};ded:${dedicatedIds.filter((id) => !skip.has(id)).sort().join(",")}`;
}

/** Schedule editing is always needed; the Setting can only add a permission on top. */
export { MERGE_DENIED } from "./merge-denied";

export function mayMerge(permissions: readonly string[], s: MergeSettings): boolean {
  if (!permissions.includes("schedule:edit")) return false;
  return s.extraPermission === null || permissions.includes(s.extraPermission);
}

/** Card #1042 (owner, 2026-12-18): whether Connect… is in the schedule's menus: the connector on in Settings › File
 *  import AND this person may import (the checks the connector-keys route makes). Off, it is not shown at all. */
export function connectorMenuShown(permissions: readonly string[], s: MergeSettings): boolean {
  return s.connectorEnabled === true && mayMerge(permissions, s);
}

/** Card #1019: per kind of difference, whether approving the file's value on the schedule (FM) needs
 *  the cell's explicit choice. Every pick but Take the file's asks: a cell set to Keep YoSched's is
 *  not staged by Show, so one reaching Approve was staged under another setting or classed otherwise
 *  then (fail closed, never a silent take). */
export type MergeAsks = { yoschedOnly: boolean; fileOnly: boolean; conflict: boolean; firstSync: boolean };
export function asksFor(s: Pick<MergeSettings, "pickYoschedOnly" | "pickFileOnly" | "pickConflict" | "pickFirstSync">): MergeAsks {
  return { yoschedOnly: s.pickYoschedOnly !== "file", fileOnly: s.pickFileOnly !== "file", conflict: s.pickConflict !== "file", firstSync: s.pickFirstSync !== "file" };
}
/** Card #1019 (review #7339 NOTE): a diff class as its asksFor key; classes that always ask or never stage have none. */
export function asksKey(cls: DiffClass): keyof MergeAsks | null {
  switch (cls) {
    case "yosched-only": return "yoschedOnly";
    case "file-only": return "fileOnly";
    case "conflict": return "conflict";
    case "first-sync": return "firstSync";
    case "file-blank": return null;
    case "in-file-conflict": return null;
  }
}

/** The pick a review row starts with. Rows the file can't settle (it disagrees with itself) ask. */
export function defaultPick(s: MergeSettings, cls: DiffClass): MergePick {
  switch (cls) {
    case "yosched-only": return s.pickYoschedOnly;
    case "file-only": return s.pickFileOnly;
    case "conflict": return s.pickConflict;
    case "first-sync": return s.pickFirstSync;
    case "file-blank": return "yosched";
    case "in-file-conflict": return "ask";
  }
}
