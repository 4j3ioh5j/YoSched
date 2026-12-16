/**
 * Card #993 P1: "Months to compare" in Merge with a file. Pure helpers, shared by the dialog and the
 * server: the six month chips around today, the file's own months, a picked span of months (never a
 * gap: every month between its ends is picked and shown), whole years, and the 366-day limit the
 * review route enforces.
 */

/** A calendar month; `month` is 1–12. */
export type Ym = { year: number; month: number };
/** The picked months, first to last; null when none is picked. */
export type Span = { from: Ym; to: Ym } | null;
export type DayRange = { start: string; end: string };

/** The most days one merge may cover (the review and apply routes refuse more). */
export const MAX_RANGE_DAYS = 366;
/** The chips around today: this many months before today's month, and this many after. */
const CHIPS_BEFORE = 1;
const CHIPS_AFTER = 4;

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => String(n).padStart(2, "0");
const index = (m: Ym) => m.year * 12 + (m.month - 1);
const fromIndex = (i: number): Ym => ({ year: Math.floor(i / 12), month: (i % 12) + 1 });
const lastDay = (m: Ym) => new Date(Date.UTC(m.year, m.month, 0)).getUTCDate();

export const ymKey = (m: Ym) => `${m.year}-${pad(m.month)}`;
export const monthLabel = (m: Ym) => `${MON[m.month - 1]} ${m.year}`;
export const sameYm = (a: Ym, b: Ym) => a.year === b.year && a.month === b.month;

function todayYm(today: string): Ym {
  return { year: Number(today.slice(0, 4)), month: Number(today.slice(5, 7)) };
}

/** The six chips around `today` (YYYY-MM-DD): last month to four months ahead. */
export function monthsAround(today: string): Ym[] {
  const t = index(todayYm(today));
  const out: Ym[] = [];
  for (let i = t - CHIPS_BEFORE; i <= t + CHIPS_AFTER; i++) out.push(fromIndex(i));
  return out;
}

/** Every chip to show: the six around today, the file's months, and every month inside the picked
 *  span (so a span never holds a month without a chip), in order, once each. */
export function chipMonths(today: string, fileMonths: readonly Ym[], span: Span): Ym[] {
  const all = new Set<number>(monthsAround(today).map(index));
  for (const m of fileMonths) all.add(index(m));
  if (span) for (let i = index(span.from); i <= index(span.to); i++) all.add(i);
  return [...all].sort((a, b) => a - b).map(fromIndex);
}

/** Whether a month is inside the span. */
export function inSpan(span: Span, m: Ym): boolean {
  return span !== null && index(m) >= index(span.from) && index(m) <= index(span.to);
}

/** A click on a chip: an unpicked month extends the span to it (the months between are picked
 *  too); a picked end shrinks the span from that end (the only one → nothing picked); a picked
 *  month inside the span picks that month alone. */
export function clickChip(span: Span, m: Ym): Span {
  if (span === null) return { from: m, to: m };
  const i = index(m);
  const a = index(span.from);
  const b = index(span.to);
  if (i < a) return { from: m, to: span.to };
  if (i > b) return { from: span.from, to: m };
  if (a === b) return null;
  if (i === a) return { from: fromIndex(a + 1), to: span.to };
  if (i === b) return { from: span.from, to: fromIndex(b - 1) };
  return { from: m, to: m };
}

/** The smallest span holding every month given; null for none. */
export function spanOf(months: readonly Ym[]): Span {
  if (months.length === 0) return null;
  const ids = months.map(index);
  return { from: fromIndex(Math.min(...ids)), to: fromIndex(Math.max(...ids)) };
}

/** The dates a span covers: the first day of its first month to the last day of its last. */
export function spanRange(span: Span): DayRange | null {
  if (span === null) return null;
  return { start: `${span.from.year}-${pad(span.from.month)}-01`, end: `${span.to.year}-${pad(span.to.month)}-${pad(lastDay(span.to))}` };
}

/** A whole year: Jan 1 to Dec 31. */
export function yearRange(year: number): DayRange {
  return { start: `${year}-01-01`, end: `${year}-12-31` };
}

/** The span a range is when it is exactly whole calendar months; null otherwise. */
export function wholeMonthsSpan(range: DayRange | null): Span {
  if (!range || range.end < range.start) return null;
  const from = todayYm(range.start);
  const to = todayYm(range.end);
  const s = { from, to };
  const r = spanRange(s);
  return r && r.start === range.start && r.end === range.end ? s : null;
}

/** Days in a range, both ends counted. */
export function rangeDays(range: DayRange): number {
  return (Date.parse(`${range.end}T00:00:00Z`) - Date.parse(`${range.start}T00:00:00Z`)) / 86_400_000 + 1;
}

/** More days than one merge may cover. */
export function tooLong(range: DayRange): boolean {
  return rangeDays(range) > MAX_RANGE_DAYS;
}

/** The Whole year menu: two years back to one ahead, plus the file's years and the year chosen
 *  (so the menu always shows the year Compare sends; card #1002), newest first. */
export function yearChoices(today: string, fileMonths: readonly Ym[], chosen = 0): number[] {
  const y = Number(today.slice(0, 4));
  const all = new Set<number>([y + 1, y, y - 1, y - 2, ...fileMonths.map((m) => m.year)]);
  if (chosen > 0) all.add(chosen);
  return [...all].sort((a, b) => b - a);
}

/** The file-months reply's list, checked: real months only, once each, in order, at most 120. */
export function parseYmList(v: unknown): Ym[] {
  if (!Array.isArray(v)) return [];
  const seen = new Map<number, Ym>();
  for (const x of v) {
    if (seen.size >= 120) break;
    const o = x as { year?: unknown; month?: unknown } | null;
    if (!o || typeof o !== "object" || !Number.isInteger(o.year) || !Number.isInteger(o.month)) continue;
    const m = { year: o.year as number, month: o.month as number };
    if (m.year < 1900 || m.year > 2999 || m.month < 1 || m.month > 12) continue;
    seen.set(index(m), m);
  }
  return [...seen.keys()].sort((a, b) => a - b).map(fromIndex);
}
