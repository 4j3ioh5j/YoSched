// Card #203: the running balance of a shift between the people who can take it, and how
// close together a person's marked shifts are.
//
// The balance is a PURE FUNCTION OF THE CELLS (plus static rules): every cell of the shift
// is one slot, whoever put it there (a person, a request, a standing commitment, any engine
// step, a follower, a repair). Each slot owes every person who could have taken it that day
// their weight's share of it (FTE, or 1 a head). balance = got − expected. Computed the same
// way for past dates (saved cells) and run dates (the engine's grid), so next month's replay
// of this month's saved cells gives the balance this run ended with.
//
// Kept apart from the engine so the counting rule has one home and its own tests.

import { weekendSecondDow } from "./scheduler-tuning";
import { mixWeight } from "./spread-groups";

function localDate(s: string): Date {
  return new Date(s + "T12:00:00");
}

function fmt(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// Cached (card #266: the spacing trial runs the engine many times, and the spacing scans call
// this per day per radius step). Pure in (date, n); bounded by clearing when it grows large.
const addDaysCache = new Map<string, Map<number, string>>();
let addDaysCached = 0;
export function addDays(date: string, n: number): string {
  let byN = addDaysCache.get(date);
  const hit = byN?.get(n);
  if (hit !== undefined) return hit;
  const d = localDate(date);
  d.setDate(d.getDate() + n);
  const out = fmt(d);
  if (++addDaysCached > 200_000) { addDaysCache.clear(); addDaysCached = 1; byN = undefined; }
  if (!byN) { byN = new Map(); addDaysCache.set(date, byN); }
  byN.set(n, out);
  return out;
}

export function dayGap(a: string, b: string): number {
  return Math.round(Math.abs(localDate(a).getTime() - localDate(b).getTime()) / 86400000);
}

/** The person's shift (id) on a date, or undefined for an empty cell. */
export type CellAt = (staffId: string, date: string) => string | undefined;

/**
 * Whether `staffId` holds a slot of `shiftTypeId` on `date`. A weekend-paired shift's Sunday
 * is the second half of the Saturday's slot when the same person holds both (one weekend =
 * one slot, as the engine has always counted a pair); a lone Sunday is its own slot.
 */
export function holdsSlot(cellAt: CellAt, staffId: string, shiftTypeId: string, weekendPaired: boolean, date: string, weekendStartDow: number): boolean {
  if (cellAt(staffId, date) !== shiftTypeId) return false;
  // Card #215: the weekend's second day comes from Settings (Sunday by default).
  if (weekendPaired && localDate(date).getDay() === weekendSecondDow(weekendStartDow) && cellAt(staffId, addDays(date, -1)) === shiftTypeId) return false;
  return true;
}

export type BalanceTally = { got: number; expected: number };

/**
 * Got and expected per person over `dates`. `shareOn(date)` gives each able person's share of
 * one slot that day (the shares of the able people add up to 1; people not in the map get 0).
 */
export function tallyBalances(opts: {
  shiftTypeId: string;
  weekendPaired: boolean;
  weekendStartDow: number;
  staffIds: readonly string[];
  dates: Iterable<string>;
  cellAt: CellAt;
  shareOn: (date: string) => ReadonlyMap<string, number>;
  into?: Map<string, BalanceTally>;
}): Map<string, BalanceTally> {
  const out = opts.into ?? new Map<string, BalanceTally>();
  for (const id of opts.staffIds) if (!out.has(id)) out.set(id, { got: 0, expected: 0 });
  for (const date of opts.dates) {
    let slots = 0;
    for (const id of opts.staffIds) {
      if (holdsSlot(opts.cellAt, id, opts.shiftTypeId, opts.weekendPaired, date, opts.weekendStartDow)) {
        slots++;
        out.get(id)!.got++;
      }
    }
    if (slots === 0) continue;
    for (const [id, share] of opts.shareOn(date)) {
      const t = out.get(id);
      if (t) t.expected += slots * share;
    }
  }
  return out;
}

/**
 * Each able person's share of one slot: weight / Σ weights of the able people. A pool whose
 * weights are all 0 shares equally (never 0/0).
 */
export function sharesOf(able: readonly { id: string; weight: number }[]): Map<string, number> {
  const m = new Map<string, number>();
  if (able.length === 0) return m;
  const total = able.reduce((s, p) => s + Math.max(0, p.weight), 0);
  for (const p of able) m.set(p.id, total > 0 ? Math.max(0, p.weight) / total : 1 / able.length);
  return m;
}

/**
 * How bunched `date` would be for a person: Σ (radius + 1 − gap)² over their marked cells
 * within `radius` days either side (the day itself excluded). 0 = nothing within reach; with
 * the default 14 a shift the next day weighs 196, one 13 days away 4, so the
 * furthest-from-everything day wins. Card #215: `radius` is the Settings value.
 */
export function spreadPenalty(isMarkedOn: (date: string) => boolean, date: string, radius: number): number {
  let p = 0;
  for (let gap = 1; gap <= radius; gap++) {
    const w = (radius + 1 - gap) ** 2;
    if (isMarkedOn(addDays(date, -gap))) p += w;
    if (isMarkedOn(addDays(date, gap))) p += w;
  }
  return p;
}

/**
 * Pay-period ranges covering `from` onward: the stored list (which rolls forward and drops old
 * periods) extended backwards in steps of `lengthDays` from its earliest period. Sorted by start.
 */
export function payPeriodsCovering(
  stored: readonly { startDate: string; endDate: string }[],
  from: string,
  lengthDays: number,
): { startDate: string; endDate: string }[] {
  const out = [...stored].sort((a, b) => a.startDate.localeCompare(b.startDate));
  if (out.length === 0 || !(lengthDays > 0)) return out;
  const lead: { startDate: string; endDate: string }[] = [];
  let start = out[0].startDate;
  while (start > from) {
    const prevStart = addDays(start, -lengthDays);
    lead.unshift({ startDate: prevStart, endDate: addDays(start, -1) });
    start = prevStart;
  }
  return [...lead, ...out];
}

/**
 * Card #339: pay-period ranges spanning [from, to]: the stored list extended backwards (as
 * payPeriodsCovering) and forwards in steps of `lengthDays` from its latest period. `anchor` is
 * the index of the stored first period in the result, so fixed blocks keep their alignment.
 */
export function payPeriodsSpanning(
  stored: readonly { startDate: string; endDate: string }[],
  from: string,
  to: string,
  lengthDays: number,
): { periods: { startDate: string; endDate: string }[]; anchor: number } {
  const periods = payPeriodsCovering(stored, from, lengthDays);
  if (periods.length === 0 || !(lengthDays > 0)) return { periods, anchor: 0 };
  const anchor = periods.length - stored.length;
  let end = periods[periods.length - 1].endDate;
  while (end < to) {
    const start = addDays(end, 1);
    end = addDays(start, lengthDays - 1);
    periods.push({ startDate: start, endDate: end });
  }
  return { periods, anchor };
}

/**
 * Card #339/#340: the pay periods count targets are judged over. Pay-period windows index only
 * dates inside the list they get, so the stored list is extended over every outside date (plus
 * one block of the longest pay-period target either side), and `anchor` is the stored first
 * period's index so the fixed blocks don't move. With no pay-period target, the stored list.
 * Used by the engine and the request-approval check alike.
 */
export function targetPayPeriods(
  stored: readonly { startDate: string; endDate: string }[],
  targets: readonly { window: string; windowCount?: number | null }[],
  outsideDates: Iterable<string>,
): { periods: { startDate: string; endDate: string }[]; anchor: number } {
  const base = stored.map((pp) => ({ startDate: pp.startDate, endDate: pp.endDate }));
  const ppTargets = targets.filter((t) => t.window === "pay_period");
  if (base.length === 0 || ppTargets.length === 0) return { periods: base, anchor: 0 };
  const last = base[base.length - 1];
  const len = Math.round((Date.parse(last.endDate + "T12:00:00Z") - Date.parse(last.startDate + "T12:00:00Z")) / 86400000) + 1;
  const n = Math.max(...ppTargets.map((t) => Math.max(1, Math.floor(t.windowCount ?? 1))));
  let from = base[0].startDate, to = last.endDate;
  for (const d of outsideDates) { if (d < from) from = d; if (d > to) to = d; }
  const { periods } = payPeriodsSpanning(base, addDays(from, -n * len), addDays(to, n * len), len);
  const anchor = periods.findIndex((pp) => pp.startDate === base[0].startDate);
  return { periods, anchor: Math.max(0, anchor) };
}

/**
 * How much more bunched one person's marked shifts get when the days in `after` change to
 * marked (true) or unmarked (false): the whole proposed state against the current one. Every
 * pair touching a changed day lies within `radius` of it; pairs away from them cancel.
 */
export function spreadChange(markedNow: (date: string) => boolean, after: ReadonlyMap<string, boolean>, radius: number): number {
  if (after.size === 0) return 0;
  const changed = [...after.keys()].sort();
  const lo = addDays(changed[0], -radius), hi = addDays(changed[changed.length - 1], radius);
  const markedAfter = (d: string) => (after.has(d) ? after.get(d)! : markedNow(d));
  const total = (marked: (d: string) => boolean): number => {
    let t = 0;
    for (let d = lo; d <= hi; d = addDays(d, 1)) if (marked(d)) t += spreadPenalty(marked, d, radius);
    return t;
  };
  return total(markedAfter) - total(markedNow);
}

// ── Card #854: spacing groups ──
// A person's marked shift on a date belongs to a spacing group (a key from spread-groups.ts);
// `groupAt(date)` gives it, or undefined for no marked shift that day. Two parts, compared in
// this order everywhere (placement and every repair, review #5782): `mix`, shifts of OTHER
// groups closer than the gap; then `same`, the old spreadPenalty within the group.

/** groupAt(date) → the group key of the person's marked shift that day, or undefined. */
export type GroupAt = (date: string) => string | undefined;

/** [mixed, same group]: how bunched a marked shift of `group` on `date` would be for the person. */
export function spacingLoad(groupAt: GroupAt, group: string, date: string, radius: number, mixGap: number): [number, number] {
  let same = 0, mix = 0;
  const reach = Math.max(radius, mixGap);
  for (let gap = 1; gap <= reach; gap++) {
    for (const g of [groupAt(addDays(date, -gap)), groupAt(addDays(date, gap))]) {
      if (g === undefined) continue;
      if (g === group) { if (gap <= radius) same += (radius + 1 - gap) ** 2; }
      else mix += mixWeight(gap, mixGap);
    }
  }
  return [mix, same];
}

/**
 * [Δ mixed, Δ same group] when the days in `after` change to a group (or to no marked shift,
 * undefined): the whole proposed state against the current one, for one person. Every pair
 * touching a changed day lies within max(radius, gap) of it; pairs away from them cancel.
 * With one group the second part equals spreadChange and the first is 0.
 */
export function spacingChange(groupNow: GroupAt, after: ReadonlyMap<string, string | undefined>, radius: number, mixGap: number): [number, number] {
  if (after.size === 0) return [0, 0];
  const changed = [...after.keys()].sort();
  const reach = Math.max(radius, mixGap);
  const lo = addDays(changed[0], -reach), hi = addDays(changed[changed.length - 1], reach);
  const groupAfter: GroupAt = (d) => (after.has(d) ? after.get(d) : groupNow(d));
  const total = (at: GroupAt): [number, number] => {
    let mix = 0, same = 0;
    for (let d = lo; d <= hi; d = addDays(d, 1)) {
      const g = at(d);
      if (g === undefined) continue;
      const [m, s] = spacingLoad(at, g, d, radius, mixGap);
      mix += m; same += s;
    }
    return [mix, same];
  };
  const [ma, sa] = total(groupAfter), [mn, sn] = total(groupNow);
  return [ma - mn, sa - sn];
}
