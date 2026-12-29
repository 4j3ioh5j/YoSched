// Card #1261: a person's share of a load of shifts ("Limit to FTE share"). A load is one shift, or the
// shifts counted together (shareGroupIds). Like the balance of card #203 it is a pure function of the
// cells: balance = got − expected, over the days since the department started counting, so part shares
// and earlier months carry over by themselves. Two things differ from that balance:
//   • expected follows the DEMAND of the days still being scheduled (what is required, or what is
//     there when that is more), so a share doesn't grow while the run fills the month;
//   • a weekend worked as a pair is one unit of the load, or two (pairedWeekendCount).

import { addDays, type BalanceTally, type CellAt } from "./shift-balance";
import { weekendSecondDow } from "./scheduler-tuning";

export type LoadCalendar = { weekendStartDow: number; isHoliday: (date: string) => boolean };

export type LoadShift = {
  id: string;
  weekendPaired: boolean;
  holidayWeekendPaired: boolean;
  pairedWeekendCount?: number; // 1 (default) or 2
  cellAt: CellAt;
  /** Each able person's part of one unit that day (the parts add up to 1). */
  shareOn: (date: string) => ReadonlyMap<string, number>;
  /** How many people the day needs; 0 for a day this run can't write (its cells alone count). */
  requiredOn: (date: string) => number;
};

const isDow = (date: string, dow: number): boolean => new Date(date + "T12:00:00").getDay() === dow;

/**
 * The two days of the weekend that `date` belongs to for a paired shift: the weekend it falls on, or
 * the one it extends as an attached holiday. Null when the day stands alone.
 */
function weekendOf(shift: LoadShift, date: string, cal: LoadCalendar): { first: string; second: string } | null {
  if (!shift.weekendPaired) return null;
  if (isDow(date, cal.weekendStartDow)) return { first: date, second: addDays(date, 1) };
  if (isDow(date, weekendSecondDow(cal.weekendStartDow))) return { first: addDays(date, -1), second: date };
  if (!shift.holidayWeekendPaired || !cal.isHoliday(date)) return null;
  const next = addDays(date, 1), prev = addDays(date, -1);
  if (isDow(next, cal.weekendStartDow)) return { first: next, second: addDays(next, 1) };
  if (isDow(prev, weekendSecondDow(cal.weekendStartDow))) return { first: addDays(prev, -1), second: prev };
  return null;
}

/**
 * What a person's cell on `date` adds to the load: 0 when it isn't this shift. When they work both
 * weekend days and a pair counts as one, only the first day adds; the second day and an attached
 * holiday add nothing. Counted as two, every day adds one (an attached holiday is the third).
 */
export function loadUnits(shift: LoadShift, staffId: string, date: string, cal: LoadCalendar): number {
  if (shift.cellAt(staffId, date) !== shift.id) return 0;
  if (shift.pairedWeekendCount === 2) return 1;
  const w = weekendOf(shift, date, cal);
  if (!w || date === w.first) return 1;
  return shift.cellAt(staffId, w.first) === shift.id && shift.cellAt(staffId, w.second) === shift.id ? 0 : 1;
}

/**
 * What a day's requirement adds to the load, its weekends worked as pairs (see loadUnits). `paired`:
 * how many people already hold the day as part of such a pair (their unit is on the first day), so a
 * weekend whose first day this run can't write isn't expected twice.
 */
export function requiredUnits(shift: LoadShift, date: string, cal: LoadCalendar, paired = 0): number {
  const need = Math.max(0, shift.requiredOn(date));
  if (need === 0 || shift.pairedWeekendCount === 2) return need;
  const w = weekendOf(shift, date, cal);
  if (!w || date === w.first) return need;
  const pairs = Math.min(Math.max(0, shift.requiredOn(w.first)), Math.max(0, shift.requiredOn(w.second)));
  return Math.max(0, need - Math.max(pairs, paired));
}

/** A day's units per person, and its demand: what is required, or what is there when that is more. */
function dayOf(shift: LoadShift, staffIds: readonly string[], date: string, cal: LoadCalendar): { units: Map<string, number>; demand: number } {
  const units = new Map<string, number>();
  let present = 0, paired = 0;
  for (const id of staffIds) {
    if (shift.cellAt(id, date) !== shift.id) continue;
    const n = loadUnits(shift, id, date, cal);
    if (n === 0) { paired++; continue; }
    present += n;
    units.set(id, n);
  }
  return { units, demand: Math.max(present, requiredUnits(shift, date, cal, paired)) };
}

/** Got and expected per person for a whole load over `days`; `into` adds to an earlier tally. */
export function tallyLoad(opts: {
  shifts: readonly LoadShift[];
  staffIds: readonly string[];
  days: Iterable<string>;
  cal: LoadCalendar;
  into?: Map<string, BalanceTally>;
}): Map<string, BalanceTally> {
  const out = opts.into ?? new Map<string, BalanceTally>();
  for (const id of opts.staffIds) if (!out.has(id)) out.set(id, { got: 0, expected: 0 });
  for (const date of opts.days) {
    for (const shift of opts.shifts) {
      const { units, demand } = dayOf(shift, opts.staffIds, date, opts.cal);
      for (const [id, n] of units) out.get(id)!.got += n;
      if (demand === 0) continue;
      for (const [id, share] of shift.shareOn(date)) {
        const t = out.get(id);
        if (t) t.expected += demand * share;
      }
    }
  }
  return out;
}

const EPS = 1e-9;

/** Is a balance (got − expected) a whole shift or more over the share? */
export function isOverShare(balance: number): boolean {
  return balance >= 1 - EPS;
}

/** Does a change leave the person over their share, and further over than they were? */
export function raisesExcess(before: number, after: number): boolean {
  return isOverShare(after) && after > before + EPS;
}

export type CellChange = readonly [staffId: string, date: string, shiftId: string | null];

/**
 * The balances of one load while a run fills it: tallyLoad over the days before the run (`fixed`, read
 * once) plus the run's days, kept up to date a day at a time. The owner of the cells calls `touch` for
 * every cell written or removed; the numbers always equal a fresh tallyLoad.
 */
export class ShareLedger {
  private readonly totals: Map<string, BalanceTally>;
  private readonly days: ReadonlySet<string>;
  private readonly dirty: Set<string>;
  private readonly records = new Map<string, { units: Map<string, number>; demand: number }[]>();
  /** How far a cell reaches: a weekend's first day decides the day after it and an attached holiday. */
  private readonly reach: number;

  constructor(private readonly o: { shifts: readonly LoadShift[]; staffIds: readonly string[]; cal: LoadCalendar; fixed: Iterable<string>; days: readonly string[] }) {
    this.totals = tallyLoad({ shifts: o.shifts, staffIds: o.staffIds, days: o.fixed, cal: o.cal });
    this.days = new Set(o.days);
    this.dirty = new Set(o.days);
    this.reach = o.shifts.some((s) => s.weekendPaired) ? 2 : 0;
  }

  touch(date: string): void {
    for (let n = -this.reach; n <= this.reach; n++) {
      const d = addDays(date, n);
      if (this.days.has(d)) this.dirty.add(d);
    }
  }

  private refresh(): void {
    if (this.dirty.size === 0) return;
    for (const date of this.dirty) {
      const was = this.records.get(date);
      const now = this.o.shifts.map((s) => dayOf(s, this.o.staffIds, date, this.o.cal));
      this.o.shifts.forEach((shift, i) => {
        for (const [id, n] of was?.[i].units ?? []) this.totals.get(id)!.got -= n;
        for (const [id, n] of now[i].units) this.totals.get(id)!.got += n;
        const more = now[i].demand - (was?.[i].demand ?? 0);
        if (more !== 0) for (const [id, share] of shift.shareOn(date)) { const t = this.totals.get(id); if (t) t.expected += more * share; }
      });
      this.records.set(date, now);
    }
    this.dirty.clear();
  }

  /** got − expected for a person (0 for someone the load doesn't track). */
  balance(staffId: string): number {
    this.refresh();
    const t = this.totals.get(staffId);
    return t ? t.got - t.expected : 0;
  }

  /**
   * got − what the days up to `date` owe: who is furthest behind now. For ranking a day's candidates: by the
   * whole month's share, someone away from the 20th is always behind those owed for the days after it, and
   * ends the month with nothing.
   */
  balanceBy(staffId: string, date: string): number {
    let out = this.balance(staffId);
    for (const [d, records] of this.records) {
      if (d > date) this.o.shifts.forEach((shift, i) => { if (records[i].demand > 0) out += records[i].demand * (shift.shareOn(d).get(staffId) ?? 0); });
    }
    return out;
  }

  /** The person's balance if these cells were changed (null = emptied). Nothing is written. */
  balanceWith(staffId: string, changes: readonly CellChange[]): number {
    const t = this.totals.get(staffId);
    if (!t) return 0;
    let out = this.balance(staffId);
    const over = new Map<string, string | undefined>(changes.map(([id, d, to]) => [`${id}:${d}`, to ?? undefined]));
    const days = new Set<string>();
    for (const [, d] of changes) for (let n = -this.reach; n <= this.reach; n++) { const x = addDays(d, n); if (this.days.has(x)) days.add(x); }
    this.o.shifts.forEach((shift, i) => {
      const after: LoadShift = { ...shift, cellAt: (id, d) => { const k = `${id}:${d}`; return over.has(k) ? over.get(k) : shift.cellAt(id, d); } };
      for (const d of days) {
        const was = this.records.get(d)![i], now = dayOf(after, this.o.staffIds, d, this.o.cal);
        out += (now.units.get(staffId) ?? 0) - (was.units.get(staffId) ?? 0);
        if (now.demand !== was.demand) out -= (now.demand - was.demand) * (shift.shareOn(d).get(staffId) ?? 0);
      }
    });
    return out;
  }
}
