/**
 * Card #611 slice 1: match a read schedule file (merge-file-read.ts) to YoSched's staff, shift
 * types and special columns. Pure: no database, no React. Nothing here is guessed: a header or a
 * date that could mean two things is flagged and left out, never picked.
 *
 * Positions in the result (`at`) are 0-based; positions in flags are 1-based with a cell
 * reference ("C1"), the way a person finds them in Excel.
 */
import { MERGE_SKIP } from "@/lib/merge-skip";
import { XLSX_DATE_HEADER, XLSX_DAY_HEADER } from "./export-xlsx";
import { resolveInitials } from "./dedicated-column-entry";
import type { DateColumnFormat } from "./print-layout";
import type { RawCell, RawScalar, RawSheet } from "./merge-file-read";

export type ColumnTarget =
  | { kind: "staff"; staffId: string }
  | { kind: "ded"; shiftTypeId: string }
  | { kind: "agg"; aggId: string }
  | { kind: "count"; countId: string }
  | { kind: "ignore" };

export type MatchSettings = {
  /** Staff columns are matched by initials or by full name; aliases match either way. */
  staffMatchKey: "initials" | "name";
  dateHeaders: string[];
  dayHeaders: string[];
  /** The day orders a text date may be written in (MM-DD and its kind = month first). */
  dateColumnFormats: DateColumnFormat[];
  /** Tokens: {MON} {MONTH} {YYYY} {MM} {M}. */
  sheetNamePattern: string;
  headerSearchRows: number;
  /** Card #628: the characters, besides spaces, between names in a list cell. Absent: a comma. */
  nameSeparators?: string;
  /** Card #640: ask who a name a LIST column holds is (unknownNames, flags). Absent: no. */
  askListNames?: boolean;
};

export type MatchContext = {
  /** `expected` false: this person needs no column of their own (inactive, no work in the range). */
  staff: readonly { id: string; initials: string; name: string; aliases: readonly string[]; expected?: boolean }[];
  /** `isOffShift` (card #627): its code alone in a dedicated or list cell means nobody. */
  shiftTypes: readonly { id: string; code: string; dedicatedColumn: boolean; isOffShift?: boolean; aliases?: readonly string[] }[];
  /** Card #629 slice 2: this upload's own reading of a text that is not a shift code
   *  (normalizeHeader text → shift type id). Used before a remembered other name. */
  codes?: Readonly<Record<string, string>>;
  /** Card #628: this upload's reading of a name in a list cell that is no one's initials
   *  (normalizeHeader text → staff id). Used before a remembered other name. */
  names?: Readonly<Record<string, string>>;
  /** Card #993 P3c: codes and names remembered as "Don't import" (normalized). Used after this
   *  upload's choice and a remembered pairing: such a text is not read and not asked about. */
  skipCodes?: ReadonlySet<string>;
  skipNames?: ReadonlySet<string>;
  aggColumns: readonly { id: string; label: string }[];
  countColumns: readonly { id: string; label: string }[];
  settings: MatchSettings;
  /** A saved layout: normalized header → target. Used first, while its target still exists. */
  /** A saved layout's column targets. Its stored date column is NOT used here: a saved position
   *  goes wrong once the file's columns move (card #611 slice 4). */
  layout: { columns: Record<string, ColumnTarget>; dateCol?: number | null } | null;
  /** Card #629: who needs a column of their own on a sheet of this month (print gives them one).
   *  null, or absent, or a sheet whose month is unknown: `expected` decides instead. */
  expectedFor?: (year: number, month0: number) => ReadonlySet<string> | null;
  /** This upload's choice of date column (0-based), by sheet name, for a sheet with two. */
  dateCols?: Readonly<Record<string, number>>;
  range: { start: string; end: string };
};

export type MergeFlagCode =
  | "no-header"
  | "ambiguous-date-column"
  | "unknown-header"
  | "ambiguous-header"
  | "duplicate-column"
  | "staff-no-column"
  | "bad-date"
  | "date-outside-sheet"
  | "duplicate-date"
  | "repeated-date-differs"
  | "missing-date"
  | "month-missing"
  | "day-mismatch"
  | "unknown-code"
  | "unknown-initials"
  | "bad-count"
  | "formula-cell";

export type MergeFlag = {
  code: MergeFlagCode;
  message: string;
  sheet?: string;
  row?: number;
  col?: number;
  cell?: string;
  date?: string;
  staffId?: string;
};

export type CellPos = { sheet: string; row: number; col: number };

export type StaffValue =
  | { kind: "blank" }
  | { kind: "code"; shiftTypeId: string; text: string }
  | { kind: "unknown-code"; text: string };

export type StaffCell = { value: StaffValue; text: string; at: CellPos[]; differs?: string[] };
export type InitialsCell = { staffIds: string[]; unknown: string[]; text: string; at: CellPos[]; differs?: string[] };
export type CountCell = { value: number | null; text: string; at: CellPos[]; differs?: string[] };

export type MatchedColumn = {
  col: number;
  header: string;
  target: ColumnTarget | null;
  reason?: "unknown" | "ambiguous" | "duplicate";
};

export type MatchedSheet = {
  name: string;
  year: number | null;
  /** 0-based month, or null when neither the name nor the dates say. */
  month: number | null;
  headerRow: number;
  dateCol: number;
  dayCol: number | null;
  columns: MatchedColumn[];
  /** Card #611 slice 6b-2a: every row (0-based) read as a date in the range, blank rows included,
   *  so the merged file can be written into the same cells. */
  dateRows: { row: number; iso: string }[];
};

export type MatchResult = {
  sheets: MatchedSheet[];
  staffCells: Map<string, StaffCell>;
  dedCells: Map<string, InitialsCell>;
  aggCells: Map<string, InitialsCell>;
  countCells: Map<string, CountCell>;
  datesSeen: string[];
  staffWithoutColumn: { sheet: string; staffIds: string[] }[];
  /** Card #627: people with no column of their own whom the sheet names in its dedicated or list
   *  columns (on dates in the range): compared only there. `headers` in column order. */
  staffOnlyInLists: { sheet: string; staffIds: string[]; headers: string[] }[];
  /** Card #629 slice 2: each text in a staff cell that is no shift code, with every cell that
   *  holds it (copies on other sheets included), by its normalized text. */
  unknownCodes: { text: string; normalized: string; cells: CellPos[] }[];
  /** Card #628: each name in a dedicated or list cell that is no one's, with every cell that
   *  holds it (copies on other sheets included), by its normalized text. */
  unknownNames: { text: string; normalized: string; cells: CellPos[] }[];
  /** Card #640: names read through this upload's pick in cells the review asks about. */
  pickedNames: string[];
  /** Card #852: rows not read because their date is outside the range, with the sheet's read
   *  columns (people, dedicated, list and count). The merge preview counts the text they hold. */
  outsideRows: { sheet: string; row: number; cols: number[] }[];
  /** Card #993 P3c: schedule cells (person-days, column-days) in the range not read because a text
   *  in them is "Don't import", chosen in this upload or remembered. */
  notImported: number;
  flags: MergeFlag[];
};

/** Card #627: a dedicated or list cell that holds only an off-shift code ("X"), and is no one's
 *  initials, says nobody is on that column that day. */
export function isNobodyText(text: string, shiftTypes: readonly { code: string; isOffShift?: boolean }[], initials: readonly string[]): boolean {
  const t = text.trim().toUpperCase();
  if (t === "") return false;
  if (initials.some((i) => i.trim().toUpperCase() === t)) return false;
  return shiftTypes.some((s) => s.isOffShift === true && s.code.trim().toUpperCase() === t);
}

export function defaultMatchSettings(dateColumnFormat: DateColumnFormat): MatchSettings {
  return {
    staffMatchKey: "initials",
    dateHeaders: [XLSX_DATE_HEADER],
    dayHeaders: [XLSX_DAY_HEADER],
    dateColumnFormats: [dateColumnFormat],
    sheetNamePattern: "{MON} {YYYY}",
    headerSearchRows: 10,
    nameSeparators: ",",
    askListNames: false,
  };
}

export function normalizeHeader(s: string): string {
  return s.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();
}

// ---------------------------------------------------------------- small helpers

const MONTHS = ["JANUARY", "FEBRUARY", "MARCH", "APRIL", "MAY", "JUNE", "JULY", "AUGUST", "SEPTEMBER", "OCTOBER", "NOVEMBER", "DECEMBER"];
const DAYS3 = ["SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"];

function colLetter(c: number): string {
  let n = c + 1;
  let s = "";
  while (n > 0) {
    const r = (n - 1) % 26;
    s = String.fromCharCode(65 + r) + s;
    n = Math.floor((n - 1) / 26);
  }
  return s;
}

/** 0-based row and column → the 1-based position fields of a flag. */
function pos(row: number, col: number): { row: number; col: number; cell: string } {
  return { row: row + 1, col: col + 1, cell: `${colLetter(col)}${row + 1}` };
}

function isFormula(c: RawCell | undefined): c is { formula: string; result: RawScalar } {
  return typeof c === "object" && c !== null && "formula" in c;
}

function scalarText(v: RawScalar | undefined): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "string") return v.trim();
  if (typeof v === "number") return String(v);
  return v.date;
}

export function cellText(c: RawCell | undefined): string {
  return isFormula(c) ? scalarText(c.result) : scalarText(c);
}

function scalarOf(c: RawCell | undefined): RawScalar {
  if (c === undefined) return null;
  return isFormula(c) ? c.result : c;
}

const pad2 = (n: number) => String(n).padStart(2, "0");
const isoOf = (y: number, m: number, d: number) => `${y}-${pad2(m)}-${pad2(d)}`;

function validIso(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? isoOf(y, m, d) : null;
}

function addDays(iso: string, n: number): string {
  const dt = new Date(`${iso}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}

function dowOf(iso: string): number {
  return new Date(`${iso}T00:00:00Z`).getUTCDay();
}

function daysInMonth(y: number, m0: number): number {
  return new Date(Date.UTC(y, m0 + 1, 0)).getUTCDate();
}

/** The dates a sheet for a month may hold: the month, plus a week either side. */
function sheetWindow(y: number, m0: number): { start: string; end: string } {
  return { start: addDays(isoOf(y, m0 + 1, 1), -7), end: addDays(isoOf(y, m0 + 1, daysInMonth(y, m0)), 7) };
}

const inSpan = (iso: string, s: { start: string; end: string }) => iso >= s.start && iso <= s.end;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The sheet name pattern → { year, month } when the name fits it. */
function monthFromName(name: string, pattern: string): { year: number | null; month: number } | null {
  const order: string[] = [];
  let re = "";
  let last = 0;
  const tok = /\{(MONTH|MON|YYYY|MM|M)\}/g;
  for (let m = tok.exec(pattern); m; m = tok.exec(pattern)) {
    re += escapeRe(pattern.slice(last, m.index)).replace(/ /g, "\\s+");
    last = m.index + m[0].length;
    order.push(m[1]);
    re += m[1] === "MONTH" ? "([A-Za-z]+)" : m[1] === "MON" ? "([A-Za-z]{3})" : m[1] === "YYYY" ? "(\\d{4})" : m[1] === "MM" ? "(\\d{2})" : "(\\d{1,2})";
  }
  re += escapeRe(pattern.slice(last)).replace(/ /g, "\\s+");
  const hit = new RegExp(`^${re}$`, "i").exec(name.trim());
  if (!hit) return null;
  let year: number | null = null;
  let month: number | null = null;
  order.forEach((t, i) => {
    const v = hit[i + 1];
    if (t === "YYYY") year = Number(v);
    else if (t === "MONTH") {
      const k = MONTHS.indexOf(v.toUpperCase());
      if (k >= 0) month = k;
    } else if (t === "MON") {
      const k = MONTHS.findIndex((mn) => mn.slice(0, 3) === v.toUpperCase());
      if (k >= 0) month = k;
    } else {
      const k = Number(v) - 1;
      if (k >= 0 && k < 12) month = k;
    }
  });
  return month === null ? null : { year, month };
}

type DateParse = { kind: "none" } | { kind: "ok"; iso: string } | { kind: "ambiguous"; isos: string[] } | { kind: "outside-range" };

const WEEKDAY_PREFIX = /^(sun|mon|tue|wed|thu|fri|sat)[a-z]*\.?,?\s+/i;

function parseDate(
  cell: RawCell | undefined,
  sheet: { year: number | null; month: number | null },
  orders: ("MD" | "DM")[],
  range: { start: string; end: string },
): DateParse {
  const v = scalarOf(cell);
  if (v !== null && typeof v === "object") return { kind: "ok", iso: v.date };
  if (typeof v !== "string") return { kind: "none" };
  const text = v.trim().replace(WEEKDAY_PREFIX, "");
  const ymd = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(text);
  if (ymd) {
    const iso = validIso(Number(ymd[1]), Number(ymd[2]), Number(ymd[3]));
    return iso ? { kind: "ok", iso } : { kind: "none" };
  }
  const ab = /^(\d{1,2})[-/.](\d{1,2})(?:[-/.](\d{4}|\d{2}))?$/.exec(text);
  if (!ab) return { kind: "none" };
  const a = Number(ab[1]);
  const b = Number(ab[2]);
  const explicitYear = ab[3] === undefined ? null : ab[3].length === 2 ? 2000 + Number(ab[3]) : Number(ab[3]);
  const known = sheet.month !== null && sheet.year !== null;
  let years: number[];
  if (explicitYear !== null) years = [explicitYear];
  else if (known) years = [sheet.year! - 1, sheet.year!, sheet.year! + 1];
  else {
    years = [];
    for (let y = Number(range.start.slice(0, 4)); y <= Number(range.end.slice(0, 4)); y++) years.push(y);
  }
  const all = new Set<string>();
  for (const o of orders) {
    const [m, d] = o === "MD" ? [a, b] : [b, a];
    for (const y of years) {
      const iso = validIso(y, m, d);
      if (iso) all.add(iso);
    }
  }
  if (all.size === 0) return { kind: "none" };
  const keep = known ? sheetWindow(sheet.year!, sheet.month!) : range;
  const fit = [...all].filter((iso) => inSpan(iso, keep)).sort();
  if (fit.length === 1) return { kind: "ok", iso: fit[0] };
  if (fit.length > 1) return { kind: "ambiguous", isos: fit };
  // Nothing fits the sheet or the range. A written year is still a real date: the caller flags it
  // as outside the sheet or skips it as outside the range.
  if (explicitYear !== null) {
    const list = [...all].sort();
    return list.length === 1 ? { kind: "ok", iso: list[0] } : { kind: "ambiguous", isos: list };
  }
  if (known) {
    const own = [...all].filter((iso) => iso.startsWith(`${sheet.year}-`)).sort();
    return own.length === 1 ? { kind: "ok", iso: own[0] } : own.length > 1 ? { kind: "ambiguous", isos: own } : { kind: "none" };
  }
  return { kind: "outside-range" };
}

function targetKey(t: ColumnTarget): string {
  switch (t.kind) {
    case "staff": return `staff:${t.staffId}`;
    case "ded": return `ded:${t.shiftTypeId}`;
    case "agg": return `agg:${t.aggId}`;
    case "count": return `count:${t.countId}`;
    case "ignore": return "ignore";
  }
}

function targetExists(t: ColumnTarget, ctx: MatchContext): boolean {
  switch (t.kind) {
    case "staff": return ctx.staff.some((s) => s.id === t.staffId);
    case "ded": return ctx.shiftTypes.some((s) => s.id === t.shiftTypeId && s.dedicatedColumn);
    case "agg": return ctx.aggColumns.some((a) => a.id === t.aggId);
    case "count": return ctx.countColumns.some((c) => c.id === t.countId);
    case "ignore": return true;
  }
}

/** Whether a column header (normalizeHeader'd) names this person: their initials or name, as
 *  Settings say, or a remembered other name. The review's column matcher and filePeople share it. */
export function headerNamesStaff(s: { initials: string; name: string; aliases: readonly string[] }, norm: string, key: MatchSettings["staffMatchKey"]): boolean {
  return normalizeHeader(key === "name" ? s.name : s.initials) === norm || s.aliases.some((al) => normalizeHeader(al) === norm);
}

/** Card #1018 L1: how many people the file's dated sheets have a column for, read as the review reads
 *  a header (headerNamesStaff), each person once. For the dialog's "· 33 people" when a file is picked. */
export function filePeople(sheets: readonly RawSheet[], settings: MatchSettings, staff: readonly { id: string; initials: string; name: string; aliases: readonly string[] }[]): number {
  const found = new Set<string>();
  for (const h of findHeaders(sheets, settings)) {
    if (h.headerRow < 0) continue;
    h.headers.forEach((text, col) => {
      if (h.dateCols.includes(col)) return;
      const norm = normalizeHeader(text);
      if (norm === "") return;
      for (const s of staff) if (headerNamesStaff(s, norm, settings.staffMatchKey)) found.add(s.id);
    });
  }
  return found.size;
}

function candidatesFor(norm: string, ctx: MatchContext): ColumnTarget[] {
  const out = new Map<string, ColumnTarget>();
  const add = (t: ColumnTarget) => out.set(targetKey(t), t);
  for (const s of ctx.staff) {
    if (headerNamesStaff(s, norm, ctx.settings.staffMatchKey)) add({ kind: "staff", staffId: s.id });
  }
  for (const st of ctx.shiftTypes) if (st.dedicatedColumn && normalizeHeader(st.code) === norm) add({ kind: "ded", shiftTypeId: st.id });
  for (const a of ctx.aggColumns) if (normalizeHeader(a.label) === norm) add({ kind: "agg", aggId: a.id });
  for (const c of ctx.countColumns) if (normalizeHeader(c.label || "#") === norm) add({ kind: "count", countId: c.id });
  return [...out.values()];
}

const PAY_PERIOD = /^PP#\d+$/i;

// ---------------------------------------------------------------- copies of one cell

type Copy<T> = { cell: T; texts: string[]; canon: string; flagged: boolean };

function addCopy<T extends { text: string; at: CellPos[]; differs?: string[] }>(
  map: Map<string, T>,
  copies: Map<string, Copy<T>>,
  key: string,
  fresh: T,
  canon: string,
  onDiffer: () => void,
): void {
  const prev = copies.get(key);
  if (!prev) {
    map.set(key, fresh);
    copies.set(key, { cell: fresh, texts: [fresh.text], canon, flagged: false });
    return;
  }
  prev.cell.at.push(...fresh.at);
  prev.texts.push(fresh.text);
  if (canon !== prev.canon || prev.flagged) {
    prev.cell.differs = [...prev.texts];
    if (!prev.flagged) {
      prev.flagged = true;
      onDiffer();
    }
  }
}

// ---------------------------------------------------------------- the matcher

/** A sheet's month (0-based) and year: from its name (the Settings pattern), else from most of its
 *  real dates; null when neither says. A name without a year takes it from the sheet's dates, else
 *  from the only range year holding that month. */
function sheetMonth(sheet: RawSheet, headerRow: number, dateCol: number | null, settings: MatchSettings, range: { start: string; end: string }): { year: number | null; month: number | null } {
  const rows = sheet.rows;
  const tally = new Map<string, number>();
  if (dateCol !== null) {
    for (let r = headerRow + 1; r < rows.length; r++) {
      const v = scalarOf(rows[r]?.[dateCol]);
      if (v !== null && typeof v === "object") tally.set(v.date.slice(0, 7), (tally.get(v.date.slice(0, 7)) ?? 0) + 1);
    }
  }
  const top = [...tally.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]?.[0] ?? null;
  const named = monthFromName(sheet.name, settings.sheetNamePattern);
  if (named) {
    const month = named.month;
    let year = named.year;
    if (year === null) {
      const fromDates = [...tally.keys()].find((k) => Number(k.slice(5, 7)) - 1 === month);
      if (fromDates) year = Number(fromDates.slice(0, 4));
      else {
        // Only a single range year holding this month settles it; with two, the year is unknown
        // and each row's date must settle it on its own (or be flagged as ambiguous).
        const fits: number[] = [];
        for (let y = Number(range.start.slice(0, 4)); y <= Number(range.end.slice(0, 4)); y++) {
          const w = { start: isoOf(y, month + 1, 1), end: isoOf(y, month + 1, daysInMonth(y, month)) };
          if (w.start <= range.end && w.end >= range.start) fits.push(y);
        }
        if (fits.length === 1) year = fits[0];
      }
    }
    return year === null ? { year: null, month: null } : { year, month };
  }
  if (top) return { year: Number(top.slice(0, 4)), month: Number(top.slice(5, 7)) - 1 };
  return { year: null, month: null };
}

export type SheetMonthInfo = { sheet: string; year: number | null; month0: number | null };

/** Card #993 P1: each sheet's month (0-based), read as the review reads it: sheetMonth with
 *  `window` in the range's place (it only settles a name written without a year). A sheet with two
 *  date columns has none chosen yet, so only its name counts. When neither the name nor real dates
 *  say, text dates that carry their own year count (a CSV's dates are text, review #7008): the
 *  month most of them are in; a text date without a year, or one that reads two ways, never counts. */
export function fileMonths(sheets: readonly RawSheet[], settings: MatchSettings, window: { start: string; end: string }): SheetMonthInfo[] {
  const found = findHeaders(sheets, settings);
  const orders = [...new Set(settings.dateColumnFormats.map((f) => (f.startsWith("M") ? ("MD" as const) : ("DM" as const))))];
  return sheets.map((sheet, i) => {
    const h = found[i];
    if (h.headerRow < 0) return { sheet: sheet.name, year: null, month0: null };
    const dateCol = h.dateCols.length === 1 ? h.dateCols[0] : null;
    const m = sheetMonth(sheet, h.headerRow, dateCol, settings, window);
    if (m.year !== null && m.month !== null) return { sheet: sheet.name, year: m.year, month0: m.month };
    if (dateCol === null) return { sheet: sheet.name, year: null, month0: null };
    const tally = new Map<string, number>();
    for (let r = h.headerRow + 1; r < sheet.rows.length; r++) {
      const v = scalarOf(sheet.rows[r]?.[dateCol]);
      if (typeof v !== "string" || !WRITTEN_YEAR.test(v.trim().replace(WEEKDAY_PREFIX, ""))) continue;
      // Every reading counts, not only those inside the window: a date that reads two ways is
      // skipped, never settled by which reading falls near today (card #1002).
      const p = parseDate(v, { year: null, month: null }, orders, ANY_DAY);
      if (p.kind === "ok") tally.set(p.iso.slice(0, 7), (tally.get(p.iso.slice(0, 7)) ?? 0) + 1);
    }
    const top = [...tally.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0]?.[0];
    return top ? { sheet: sheet.name, year: Number(top.slice(0, 4)), month0: Number(top.slice(5, 7)) - 1 } : { sheet: sheet.name, year: null, month0: null };
  });
}
/** No day is outside it. */
const ANY_DAY = { start: "0001-01-01", end: "9999-12-31" };
/** A text date that carries its year: 2027-01-15, 01/15/2027, 15.01.27. */
const WRITTEN_YEAR = /^(\d{4}-\d{1,2}-\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.](\d{4}|\d{2}))$/;

export type SheetOutside = { name: string; year: number; month: number };

/** Card #624: the sheets that can hold a date in the range. A sheet is left out only when its month
 *  is known and its dates (the month, plus a week either side) all fall outside the range; a sheet
 *  with no header, two date columns not yet chosen, or no known month is kept (it is flagged when
 *  matched). */
export function sheetsForRange(sheets: readonly RawSheet[], settings: MatchSettings, range: { start: string; end: string }, chosenDateCols?: Readonly<Record<string, number>>): { keep: RawSheet[]; outside: SheetOutside[] } {
  const found = findHeaders(sheets, settings);
  const keep: RawSheet[] = [];
  const outside: SheetOutside[] = [];
  sheets.forEach((sheet, i) => {
    const h = found[i];
    if (h.headerRow < 0) return void keep.push(sheet);
    const chosen = chosenDateCols?.[sheet.name];
    // Two date columns, none chosen yet: kept, so the review can show the choice.
    if (h.dateCols.length > 1 && (chosen === undefined || !h.dateCols.includes(chosen))) return void keep.push(sheet);
    const dateCol = h.dateCols.length === 1 ? h.dateCols[0] : chosen!;
    const { year, month } = sheetMonth(sheet, h.headerRow, dateCol, settings, range);
    if (year === null || month === null) return void keep.push(sheet);
    const win = sheetWindow(year, month);
    if (win.start <= range.end && win.end >= range.start) keep.push(sheet);
    else outside.push({ name: sheet.name, year, month });
  });
  return { keep, outside };
}

export type SheetHeaders = { sheet: string; headerRow: number; headers: string[]; dateCols: number[] };

/** Each sheet's header row (the first row near the top with a date header) and its date
 *  columns, found whether or not the sheet can be matched; headerRow -1 when there is none. */
export function findHeaders(sheets: readonly RawSheet[], settings: MatchSettings): SheetHeaders[] {
  const dateHeads = new Set(settings.dateHeaders.map(normalizeHeader));
  return sheets.map((sheet) => {
    for (let r = 0; r < Math.min(sheet.rows.length, settings.headerSearchRows); r++) {
      const row = sheet.rows[r] ?? [];
      const dateCols = row.flatMap((v, i) => (dateHeads.has(normalizeHeader(cellText(v))) ? [i] : []));
      if (dateCols.length > 0) return { sheet: sheet.name, headerRow: r, headers: row.map((v) => cellText(v)), dateCols };
    }
    return { sheet: sheet.name, headerRow: -1, headers: [], dateCols: [] };
  });
}

export function matchScheduleFile(sheets: readonly RawSheet[], ctx: MatchContext): MatchResult {
  const flags: MergeFlag[] = [];
  const out: MatchResult = {
    sheets: [],
    staffCells: new Map(),
    dedCells: new Map(),
    aggCells: new Map(),
    countCells: new Map(),
    datesSeen: [],
    staffWithoutColumn: [],
    staffOnlyInLists: [],
    unknownCodes: [],
    unknownNames: [],
    notImported: 0,
    pickedNames: [],
    outsideRows: [],
    flags,
  };
  const staffCopies = new Map<string, Copy<StaffCell>>();
  const dedCopies = new Map<string, Copy<InitialsCell>>();
  const aggCopies = new Map<string, Copy<InitialsCell>>();
  const countCopies = new Map<string, Copy<CountCell>>();
  const seen = new Set<string>();

  const dateHeads = new Set(ctx.settings.dateHeaders.map(normalizeHeader));
  const dayHeads = new Set(ctx.settings.dayHeaders.map(normalizeHeader));
  const orders = [...new Set(ctx.settings.dateColumnFormats.map((f) => (f.startsWith("M") ? ("MD" as const) : ("DM" as const))))];
  const entryStaff = ctx.staff.map((s) => ({ id: s.id, initials: s.initials }));
  const entryInitials = entryStaff.map((s) => s.initials);
  const shiftByCode = new Map(ctx.shiftTypes.map((s) => [s.code.trim(), s]));
  // Card #629 slice 2: after the real codes, this upload's choices, then remembered other names.
  const shiftById = new Map(ctx.shiftTypes.map((s) => [s.id, s]));
  const byAlias = new Map<string, (typeof ctx.shiftTypes)[number]>();
  for (const s of ctx.shiftTypes) for (const a of s.aliases ?? []) byAlias.set(normalizeHeader(a), s);
  const unknownCodes = new Map<string, { text: string; normalized: string; cells: CellPos[] }>();
  // Card #993 P3c: the cells not read because of Don't import (one per person-day or column-day).
  const skippedCells = new Set<string>();
  /** Don't import remembered, and nothing of this upload or a remembered pairing reads the text. */
  const rememberedSkip = (set: ReadonlySet<string> | undefined, chosen: string | undefined, norm: string) => chosen === undefined && set?.has(norm) === true;
  // Card #628: a name that is no one's initials: this upload's pick, then a remembered other name.
  const entryById = new Map(entryStaff.map((s) => [s.id, s]));
  const staffByAlias = new Map<string, (typeof entryStaff)[number]>();
  for (const s of ctx.staff) for (const a of s.aliases) staffByAlias.set(normalizeHeader(a), entryById.get(s.id)!);
  // Card #640: whether the cell being read is one the review asks about (dedicated columns
  // always; list columns only with the setting on), and the picked names read in such cells.
  let askingNow = false;
  const pickedNames = new Set<string>();
  const nameOpts = {
    separators: ctx.settings.nameSeparators,
    byText: (upper: string) => {
      const norm = normalizeHeader(upper);
      const picked = ctx.names?.[norm];
      if (picked === MERGE_SKIP) return undefined; // card #993 P3b: Don't import, not even as remembered
      const byPick = picked !== undefined ? entryById.get(picked) : undefined;
      if (byPick && askingNow) pickedNames.add(norm);
      return byPick ?? staffByAlias.get(norm);
    },
  };
  const unknownNames = new Map<string, { text: string; normalized: string; cells: CellPos[] }>();
  const staffName = (id: string) => ctx.staff.find((s) => s.id === id)?.initials ?? id;

  const found = findHeaders(sheets, ctx.settings);
  for (const [si, sheet] of sheets.entries()) {
    const rows = sheet.rows;
    const { headerRow, dateCols } = found[si];
    if (headerRow < 0) {
      flags.push({ code: "no-header", sheet: sheet.name, message: `Sheet "${sheet.name}" has no row with a date header, so it was not read.` });
      continue;
    }
    // Two date columns: never pick one. Only this upload's own choice settles it.
    let dateCol = dateCols[0];
    if (dateCols.length > 1) {
      const chosen = ctx.dateCols?.[sheet.name];
      if (chosen === undefined || !dateCols.includes(chosen)) {
        flags.push({ code: "ambiguous-date-column", sheet: sheet.name, ...pos(headerRow, dateCols[1]), message: `"${sheet.name}" has more than one date column; choose which one holds the dates. The sheet was not read.` });
        continue;
      }
      dateCol = chosen;
    }
    const head = rows[headerRow] ?? [];
    const dc = head.findIndex((v, i) => i !== dateCol && dayHeads.has(normalizeHeader(cellText(v))));
    const dayCol = dc >= 0 ? dc : null;

    // Columns: every header cell and every column with something in the body.
    const colSet = new Set<number>();
    head.forEach((v, i) => { if (cellText(v) !== "") colSet.add(i); });
    for (let r = headerRow + 1; r < rows.length; r++) (rows[r] ?? []).forEach((v, i) => { if (cellText(v) !== "") colSet.add(i); });
    colSet.delete(dateCol);
    if (dayCol !== null) colSet.delete(dayCol);

    const columns: MatchedColumn[] = [];
    for (const col of [...colSet].sort((a, b) => a - b)) {
      const header = cellText(head[col]);
      const at = pos(headerRow, col);
      if (header === "") {
        let onlyLabels = true;
        for (let r = headerRow + 1; r < rows.length && onlyLabels; r++) {
          const t = cellText(rows[r]?.[col]);
          if (t !== "" && !PAY_PERIOD.test(t)) onlyLabels = false;
        }
        if (onlyLabels) columns.push({ col, header, target: { kind: "ignore" } });
        else {
          columns.push({ col, header, target: null, reason: "unknown" });
          flags.push({ code: "unknown-header", sheet: sheet.name, ...at, message: `Column ${at.cell.replace(/\d+$/, "")} on "${sheet.name}" has no header but holds data; it was not read.` });
        }
        continue;
      }
      const norm = normalizeHeader(header);
      const saved = ctx.layout?.columns[norm];
      if (saved && targetExists(saved, ctx)) {
        columns.push({ col, header, target: saved });
        continue;
      }
      const cands = candidatesFor(norm, ctx);
      if (cands.length === 1) columns.push({ col, header, target: cands[0] });
      else if (cands.length === 0) {
        columns.push({ col, header, target: null, reason: "unknown" });
        flags.push({ code: "unknown-header", sheet: sheet.name, ...at, message: `"${header}" on "${sheet.name}" matches no staff member or column; it was not read.` });
      } else {
        columns.push({ col, header, target: null, reason: "ambiguous" });
        flags.push({ code: "ambiguous-header", sheet: sheet.name, ...at, message: `"${header}" on "${sheet.name}" could be more than one thing; it was not read.` });
      }
    }
    // Two columns on one target: neither is used.
    const byTarget = new Map<string, MatchedColumn[]>();
    for (const c of columns) {
      if (!c.target || c.target.kind === "ignore") continue;
      const k = targetKey(c.target);
      byTarget.set(k, [...(byTarget.get(k) ?? []), c]);
    }
    for (const group of byTarget.values()) {
      if (group.length < 2) continue;
      for (const c of group) {
        c.target = null;
        c.reason = "duplicate";
        flags.push({ code: "duplicate-column", sheet: sheet.name, ...pos(headerRow, c.col), message: `"${c.header}" on "${sheet.name}" appears in more than one column; none of them was read.` });
      }
    }

    // The sheet's month: from its name, else from most of its real dates.
    const { year, month } = sheetMonth(sheet, headerRow, dateCol, ctx.settings, ctx.range);
    const win = month !== null && year !== null ? sheetWindow(year, month) : null;

    const matched: MatchedSheet = { name: sheet.name, year, month, headerRow, dateCol, dayCol, columns, dateRows: [] };
    out.sheets.push(matched);
    const mapped = columns.filter((c) => c.target && c.target.kind !== "ignore") as (MatchedColumn & { target: ColumnTarget })[];

    const seenHere = new Set<string>();
    // Card #627: the last row with a date; blank-date rows under it are a footer, read silently past.
    let lastDated = -1;
    for (let r = headerRow + 1; r < rows.length; r++) {
      const k = parseDate(rows[r]?.[dateCol], { year, month }, orders, ctx.range).kind;
      if (k === "ok" || k === "outside-range") lastDated = r;
    }
    const named = new Map<string, Set<number>>(); // staff id → the list/dedicated columns naming them
    for (let r = headerRow + 1; r < rows.length; r++) {
      const row = rows[r] ?? [];
      if (dateHeads.has(normalizeHeader(cellText(row[dateCol])))) continue; // a repeated header row
      const hasData = mapped.some((c) => cellText(row[c.col]) !== "");
      const p = parseDate(row[dateCol], { year, month }, orders, ctx.range);
      const dateAt = pos(r, dateCol);
      if (p.kind === "none" || p.kind === "ambiguous") {
        const text = cellText(row[dateCol]);
        if (hasData && text.trim() === "") {
          if (lastDated < 0 || r < lastDated) flags.push({ code: "bad-date", sheet: sheet.name, ...dateAt, message: `Row ${r + 1} on "${sheet.name}" has no date; it was not read.` });
        } else if (hasData) {
          flags.push({
            code: "bad-date",
            sheet: sheet.name,
            ...dateAt,
            message: p.kind === "ambiguous"
              ? `The date "${text}" in ${dateAt.cell} on "${sheet.name}" could be ${p.isos.join(" or ")}; the row was not read.`
              : `"${text}" in ${dateAt.cell} on "${sheet.name}" is not a date; the row was not read.`,
          });
        }
        continue;
      }
      const outside = () => void out.outsideRows.push({ sheet: sheet.name, row: r, cols: mapped.map((c) => c.col) });
      if (p.kind === "outside-range") { outside(); continue; }
      const iso = p.iso;
      if (win && !inSpan(iso, win)) {
        if (hasData) flags.push({ code: "date-outside-sheet", sheet: sheet.name, ...dateAt, date: iso, message: `${iso} in ${dateAt.cell} does not belong on "${sheet.name}"; the row was not read.` });
        if (!inSpan(iso, ctx.range)) outside();
        continue;
      }
      if (!inSpan(iso, ctx.range)) { outside(); continue; }
      if (seenHere.has(iso)) {
        flags.push({ code: "duplicate-date", sheet: sheet.name, ...dateAt, date: iso, message: `${iso} appears twice on "${sheet.name}"; the second row (${dateAt.cell}) was not read.` });
        continue;
      }
      seenHere.add(iso);
      seen.add(iso);
      matched.dateRows.push({ row: r, iso });
      if (dayCol !== null) {
        const dayText = cellText(row[dayCol]).toUpperCase();
        if (dayText !== "" && dayText.slice(0, 3) !== DAYS3[dowOf(iso)]) {
          const dAt = pos(r, dayCol);
          flags.push({ code: "day-mismatch", sheet: sheet.name, ...dAt, date: iso, message: `${dAt.cell} on "${sheet.name}" says ${cellText(row[dayCol])}, but ${iso} is a ${DAYS3[dowOf(iso)]}.` });
        }
      }

      for (const c of mapped) {
        const raw = row[c.col];
        const at = pos(r, c.col);
        const where: CellPos = { sheet: sheet.name, row: r, col: c.col };
        if (isFormula(raw)) flags.push({ code: "formula-cell", sheet: sheet.name, ...at, date: iso, message: `${at.cell} on "${sheet.name}" holds a formula; its result was used.` });
        const text = cellText(raw);
        const t = c.target;
        if (t.kind === "staff") {
          let value: StaffValue;
          if (text === "") value = { kind: "blank" };
          else {
            let st = shiftByCode.get(text);
            if (!st) {
              const ci = ctx.shiftTypes.filter((s) => s.code.trim().toUpperCase() === text.toUpperCase());
              if (ci.length === 1) st = ci[0];
            }
            if (!st) {
              const norm = normalizeHeader(text);
              const chosen = ctx.codes?.[norm];
              // Card #993 P3b (review #7102): Don't import is never read, not even as remembered.
              st = chosen === MERGE_SKIP ? undefined : (chosen !== undefined ? shiftById.get(chosen) : undefined) ?? byAlias.get(norm);
            }
            const norm = normalizeHeader(text);
            if (st) value = { kind: "code", shiftTypeId: st.id, text };
            else if (ctx.codes?.[norm] === MERGE_SKIP || rememberedSkip(ctx.skipCodes, ctx.codes?.[norm], norm)) {
              // Card #993 P3c: not read (the diff skips an unknown code). Chosen now: still listed, so
              // the choice can change; remembered: not asked again.
              value = { kind: "unknown-code", text };
              skippedCells.add(`staff|${t.staffId}|${iso}`);
              if (ctx.codes?.[norm] === MERGE_SKIP) {
                (unknownCodes.get(norm) ?? unknownCodes.set(norm, { text, normalized: norm, cells: [] }).get(norm)!).cells.push(where);
                flags.push({ code: "unknown-code", sheet: sheet.name, ...at, date: iso, staffId: t.staffId, message: `"${text}" in ${at.cell} on "${sheet.name}" is not a shift code.` });
              }
            } else {
              value = { kind: "unknown-code", text };
              const u = unknownCodes.get(norm) ?? unknownCodes.set(norm, { text, normalized: norm, cells: [] }).get(norm)!;
              u.cells.push(where);
              flags.push({ code: "unknown-code", sheet: sheet.name, ...at, date: iso, staffId: t.staffId, message: `"${text}" in ${at.cell} on "${sheet.name}" is not a shift code.` });
            }
          }
          const canon = value.kind === "blank" ? "" : value.kind === "code" ? `code:${value.shiftTypeId}` : `unknown:${value.text.toUpperCase()}`;
          addCopy(out.staffCells, staffCopies, `${t.staffId}|${iso}`, { value, text, at: [where] }, canon, () =>
            flags.push({ code: "repeated-date-differs", date: iso, staffId: t.staffId, sheet: sheet.name, ...at, message: `${iso} for ${staffName(t.staffId)} differs between sheets; it was not imported.` }),
          );
        } else if (t.kind === "ded" || t.kind === "agg") {
          askingNow = t.kind === "ded" || ctx.settings.askListNames === true;
          const res = resolveInitials(text, entryStaff, nameOpts);
          const nobody = res.resolved.length === 0 && isNobodyText(text, ctx.shiftTypes, entryInitials);
          if (nobody) res.unknown = [];
          // Card #640: a list column not asked about keeps its unknowns on the cell (the review
          // shows them with its differences) but adds no question and no line to look at.
          // Card #993 P3c (review #7115 W3): a name remembered as Don't import stays unknown ON THE CELL
          // (so the cell is never read as "nobody else": no removal is inferred from it), but it is not
          // asked about again. Chosen now (MERGE_SKIP), it stays asked, so the choice can change.
          const asked = askingNow ? res.unknown.filter((u) => { const n = normalizeHeader(u); return !rememberedSkip(ctx.skipNames, ctx.names?.[n], n); }) : [];
          if (askingNow && res.unknown.some((u) => { const n = normalizeHeader(u); return ctx.names?.[n] === MERGE_SKIP || rememberedSkip(ctx.skipNames, ctx.names?.[n], n); })) {
            skippedCells.add(`${t.kind}|${t.kind === "ded" ? t.shiftTypeId : t.aggId}|${iso}`);
          }
          for (const u of asked) {
            const norm = normalizeHeader(u);
            (unknownNames.get(norm) ?? unknownNames.set(norm, { text: u, normalized: norm, cells: [] }).get(norm)!).cells.push(where);
          }
          const staffIds = res.resolved.map((s) => s.id);
          for (const id of staffIds) (named.get(id) ?? named.set(id, new Set()).get(id)!).add(c.col);
          if (asked.length > 0) flags.push({ code: "unknown-initials", sheet: sheet.name, ...at, date: iso, message: `${asked.join(", ")} in ${at.cell} on "${sheet.name}" ${asked.length === 1 ? "is" : "are"} no one's initials.` });
          // Blank (no information) and nobody ("X") are different copies (review #3691).
          const canon = text.trim() === "" ? "blank" : nobody ? "nobody" : [...staffIds].sort().join(",") + "|" + res.unknown.map((u) => u.toUpperCase()).sort().join(",");
          const id = t.kind === "ded" ? t.shiftTypeId : t.aggId;
          const map = t.kind === "ded" ? out.dedCells : out.aggCells;
          const copies = t.kind === "ded" ? dedCopies : aggCopies;
          addCopy(map, copies, `${id}|${iso}`, { staffIds, unknown: res.unknown, text, at: [where] }, canon, () =>
            flags.push({ code: "repeated-date-differs", date: iso, sheet: sheet.name, ...at, message: `${iso} in column "${c.header}" differs between sheets; it was not imported.` }),
          );
        } else if (t.kind === "count") {
          let value: number | null = null;
          if (text !== "") {
            if (/^-?\d+(\.\d+)?$/.test(text)) value = Number(text);
            else flags.push({ code: "bad-count", sheet: sheet.name, ...at, date: iso, message: `"${text}" in ${at.cell} on "${sheet.name}" is not a number.` });
          }
          addCopy(out.countCells, countCopies, `${t.countId}|${iso}`, { value, text, at: [where] }, value === null ? `text:${text}` : `n:${value}`, () =>
            flags.push({ code: "repeated-date-differs", date: iso, sheet: sheet.name, ...at, message: `${iso} in column "${c.header}" differs between sheets.` }),
          );
        }
      }
    }

    // Staff with no column on this sheet: their cells say nothing here.
    const withCol = new Set(mapped.flatMap((c) => (c.target.kind === "staff" ? [c.target.staffId] : [])));
    const onlyInLists = ctx.staff.filter((s) => !withCol.has(s.id) && named.has(s.id)).map((s) => s.id).sort();
    if (onlyInLists.length > 0) {
      const cols = new Set(onlyInLists.flatMap((id) => [...named.get(id)!]));
      out.staffOnlyInLists.push({ sheet: sheet.name, staffIds: onlyInLists, headers: columns.filter((c) => cols.has(c.col)).map((c) => c.header) });
    }
    const printed = matched.year !== null && matched.month !== null ? ctx.expectedFor?.(matched.year, matched.month) ?? null : null;
    const needsColumn = (s: MatchContext["staff"][number]) => (printed ? printed.has(s.id) : s.expected !== false);
    const missing = ctx.staff.filter((s) => needsColumn(s) && !withCol.has(s.id) && !named.has(s.id)).map((s) => s.id);
    if (missing.length > 0) {
      out.staffWithoutColumn.push({ sheet: sheet.name, staffIds: missing });
      flags.push({ code: "staff-no-column", sheet: sheet.name, message: `"${sheet.name}" has no column for ${missing.map(staffName).join(", ")}.` });
    }
  }

  out.datesSeen = [...seen].sort();
  out.unknownCodes = [...unknownCodes.values()].sort((p, q) => p.normalized.localeCompare(q.normalized));
  out.unknownNames = [...unknownNames.values()].sort((p, q) => p.normalized.localeCompare(q.normalized));
  out.pickedNames = [...pickedNames].sort();
  out.notImported = skippedCells.size;

  // Missing dates and months.
  const rangeDates: string[] = [];
  for (let d = ctx.range.start; d <= ctx.range.end; d = addDays(d, 1)) rangeDates.push(d);
  const knownMonths = new Set(out.sheets.filter((s) => s.month !== null && s.year !== null).map((s) => `${s.year}-${pad2(s.month! + 1)}`));
  const anyUnknown = out.sheets.some((s) => s.month === null || s.year === null);
  const missingDates = rangeDates.filter((d) => !seen.has(d) && (knownMonths.has(d.slice(0, 7)) || anyUnknown));
  for (const d of missingDates) flags.push({ code: "missing-date", date: d, message: `${d} is not in the file.` });
  if (!anyUnknown) {
    const months = [...new Set(rangeDates.map((d) => d.slice(0, 7)))];
    for (const mo of months) if (!knownMonths.has(mo)) flags.push({ code: "month-missing", date: mo, message: `The file has no sheet for ${mo}.` });
  }
  return out;
}
