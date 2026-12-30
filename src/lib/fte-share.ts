// Card #1261: a person's share of a load of shifts ("Share by FTE"). A load is one shift, or the
// shifts counted together (shareGroupIds). Like the balance of card #203 it is a pure function of the
// cells: balance = got − expected over the days it is given: one calendar month, or all days since the
// department started counting (card #1301: that one only breaks ties). Two things differ from that balance:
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

/** Card #1301: does a change leave the person with more of the load in all? A shift moved from one month to the next doesn't. */
export function addsLoad(before: number, after: number): boolean {
  return after > before + EPS;
}

/** Card #1266: what decides which requested shifts of earlier months stop counting. */
export type ExtraRequests = {
  requested: (staffId: string, date: string, shiftId: string) => boolean;
  /** The number the person's own minimums give them in that month (0 = none). */
  ownNumber: (staffId: string, month: string) => number;
};

type EarlierCount = { got: number; expected: number; asked: number };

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

  constructor(private readonly o: { shifts: readonly LoadShift[]; staffIds: readonly string[]; cal: LoadCalendar; fixed: Iterable<string>; days: readonly string[]; month?: string; extra?: ExtraRequests }) {
    const fixed = [...o.fixed];
    this.totals = tallyLoad({ shifts: o.shifts, staffIds: o.staffIds, days: fixed, cal: o.cal });
    if (o.extra && o.month) {
      for (const d of fixed) this.addEarlier(d, 1);
      this.settle();
    }
    this.days = new Set(o.days);
    this.dirty = new Set(o.days);
    this.reach = o.shifts.some((s) => s.weekendPaired) ? 2 : 0;
  }

  // Card #1266, per earlier month and person: got, expected, and how many of the got were asked for.
  private readonly earlier = new Map<string, Map<string, EarlierCount>>();
  private readonly aside = new Map<string, number>();

  private addEarlier(date: string, sign: 1 | -1, records?: { units: Map<string, number>; demand: number; asked?: Map<string, number> }[]): void {
    const m = date.slice(0, 7);
    if (!this.o.extra || m >= this.o.month!) return;
    if (!this.earlier.has(m)) this.earlier.set(m, new Map(this.o.staffIds.map((id) => [id, { got: 0, expected: 0, asked: 0 }])));
    const rows = this.earlier.get(m)!;
    this.o.shifts.forEach((s, i) => {
      const r = records?.[i] ?? dayOf(s, this.o.staffIds, date, this.o.cal);
      for (const [id, n] of r.units) {
        const t = rows.get(id)!;
        t.got += sign * n;
        if (this.o.extra!.requested(id, date, s.id)) t.asked += sign * n;
      }
      if (r.demand > 0) for (const [id, share] of s.shareOn(date)) { const t = rows.get(id); if (t) t.expected += sign * r.demand * share; }
    });
  }

  /** Month by month: the shifts a person asked for above the number they were due then are set aside. */
  private settle(): void {
    for (const id of this.o.staffIds) this.aside.set(id, this.asideOf(id));
  }

  /** What `settle` sets aside for one person. `more`: a what-if, added per month. */
  private asideOf(id: string, more?: ReadonlyMap<string, EarlierCount>): number {
    let balance = 0, aside = 0;
    for (const m of [...this.earlier.keys()].sort()) {
      const t = this.earlier.get(m)!.get(id)!, x = more?.get(m);
      const got = t.got + (x?.got ?? 0), expected = t.expected + (x?.expected ?? 0), asked = t.asked + (x?.asked ?? 0);
      const number = Math.max(0, Math.ceil(Math.max(expected - balance, this.o.extra!.ownNumber(id, m)) - EPS));
      const over = Math.min(asked, Math.max(0, got - number));
      balance += got - expected - over;
      aside += over;
    }
    return aside;
  }

  /** Requested shifts of earlier months that no longer count against the person: only a tie-break. */
  setAside(staffId: string): number {
    this.refresh();
    return this.aside.get(staffId) ?? 0;
  }

  touch(date: string): void {
    for (let n = -this.reach; n <= this.reach; n++) {
      const d = addDays(date, n);
      if (this.days.has(d)) this.dirty.add(d);
    }
  }

  private refresh(): void {
    if (this.dirty.size === 0) return;
    let resettle = false;
    for (const date of this.dirty) {
      const was = this.records.get(date);
      const now = this.o.shifts.map((s) => dayOf(s, this.o.staffIds, date, this.o.cal));
      this.o.shifts.forEach((shift, i) => {
        for (const [id, n] of was?.[i].units ?? []) this.totals.get(id)!.got -= n;
        for (const [id, n] of now[i].units) this.totals.get(id)!.got += n;
        const more = now[i].demand - (was?.[i].demand ?? 0);
        if (more !== 0) for (const [id, share] of shift.shareOn(date)) { const t = this.totals.get(id); if (t) t.expected += more * share; }
      });
      if (this.o.extra && date.slice(0, 7) < this.o.month!) {
        if (was) this.addEarlier(date, -1, was);
        this.addEarlier(date, 1, now);
        resettle = true;
      }
      this.records.set(date, now);
    }
    this.dirty.clear();
    if (resettle) this.settle();
  }

  /** got − expected for a person (0 for someone the load doesn't track). */
  balance(staffId: string): number {
    this.refresh();
    const t = this.totals.get(staffId);
    return t ? t.got - t.expected - (this.aside.get(staffId) ?? 0) : 0;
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
    // Card #1266: a change in an earlier month of the run also changes what is set aside of that month.
    const earlier = new Map<string, EarlierCount>();
    this.o.shifts.forEach((shift, i) => {
      const after: LoadShift = { ...shift, cellAt: (id, d) => { const k = `${id}:${d}`; return over.has(k) ? over.get(k) : shift.cellAt(id, d); } };
      for (const d of days) {
        const was = this.records.get(d)![i], now = dayOf(after, this.o.staffIds, d, this.o.cal);
        const got = (now.units.get(staffId) ?? 0) - (was.units.get(staffId) ?? 0);
        const expected = now.demand !== was.demand ? (now.demand - was.demand) * (shift.shareOn(d).get(staffId) ?? 0) : 0;
        out += got - expected;
        const m = d.slice(0, 7);
        if (this.o.extra && m < this.o.month! && (got !== 0 || expected !== 0)) {
          const e = earlier.get(m) ?? { got: 0, expected: 0, asked: 0 };
          earlier.set(m, { got: e.got + got, expected: e.expected + expected, asked: e.asked + (this.o.extra.requested(staffId, d, shift.id) ? got : 0) });
        }
      }
    });
    return earlier.size > 0 ? out + (this.aside.get(staffId) ?? 0) - this.asideOf(staffId, earlier) : out;
  }
}
