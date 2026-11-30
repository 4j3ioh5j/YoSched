/**
 * Card #611 slice 5: the everyday checks of a merge, run on the SERVER on the whole proposed
 * schedule (live cells with every picked change applied): the grid's own cell rules
 * (checkCellWarnings), day staffing and shift counts (checkDayStaffing) and pay-period hours
 * (checkStaffPPHours). Pure: the checks are passed in. Only what the changes ADD is reported;
 * a problem made worse counts as new, because each message carries its figures. A warning's id
 * names the rule, where it is and its message, so apply can tell whether the user saw it.
 */
import type { MergeSettings } from "./merge-settings";

export type GridCell = { shiftTypeId: string; code: string };
export type GridMap = ReadonlyMap<string, GridCell>;
export type Change = { staffId: string; date: string; shiftTypeId: string | null };
export type SoftWarning = { kind: "rule" | "staffing" | "hours"; id: string; blocking: boolean; message: string };

export type SoftCheckInput = {
  changes: readonly Change[];
  /** Live cells, keyed "staffId:date" as the grid keys them. */
  live: GridMap;
  codeOf: (shiftTypeId: string) => string;
  cellCheck: (staffId: string, date: string, map: GridMap) => string[];
  dayCheck: (date: string, map: GridMap) => string[];
  /** One person's hours warning for one pay period, or null. */
  hoursCheck: (staffId: string, periodId: string, map: GridMap) => string | null;
  /** The pay period holding a date, or null when none does. */
  periodOf: (date: string) => string | null;
  hardRuleMode: MergeSettings["hardRuleMode"];
};

const gk = (staffId: string, date: string) => `${staffId}:${date}`;
const addDays = (date: string, n: number) => new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

export function proposedGrid(live: GridMap, changes: readonly Change[], codeOf: (id: string) => string): Map<string, GridCell> {
  const m = new Map(live);
  for (const c of changes) {
    if (c.shiftTypeId === null) m.delete(gk(c.staffId, c.date));
    else m.set(gk(c.staffId, c.date), { shiftTypeId: c.shiftTypeId, code: codeOf(c.shiftTypeId) });
  }
  return m;
}

/** "staffId|date" of a change → the warnings it brings. */
export function softChecks(input: SoftCheckInput): Map<string, SoftWarning[]> {
  const after = proposedGrid(input.live, input.changes, input.codeOf);
  const out = new Map<string, SoftWarning[]>();
  const seen = new Set<string>();
  const add = (rowKey: string, w: SoftWarning) => {
    if (seen.has(w.id)) return;
    seen.add(w.id);
    const l = out.get(rowKey);
    if (l) l.push(w); else out.set(rowKey, [w]);
  };
  const sorted = [...input.changes].sort((a, b) => (a.date === b.date ? a.staffId.localeCompare(b.staffId) : a.date.localeCompare(b.date)));

  // The grid's cell rules: the changed day and the days beside it.
  for (const c of sorted) {
    for (const d of [addDays(c.date, -1), c.date, addDays(c.date, 1)]) {
      const was = new Set(input.cellCheck(c.staffId, d, input.live));
      for (const m of input.cellCheck(c.staffId, d, after)) {
        if (!was.has(m)) add(`${c.staffId}|${c.date}`, { kind: "rule", id: `rule|${c.staffId}|${d}|${m}`, blocking: input.hardRuleMode === "block", message: m });
      }
    }
  }
  // Day staffing and shift counts: once per changed day, on its first changed row.
  const firstOnDay = new Map<string, Change>();
  for (const c of sorted) if (!firstOnDay.has(c.date)) firstOnDay.set(c.date, c);
  for (const [d, c] of firstOnDay) {
    const was = new Set(input.dayCheck(d, input.live));
    for (const m of input.dayCheck(d, after)) {
      if (!was.has(m)) add(`${c.staffId}|${c.date}`, { kind: "staffing", id: `staffing|${d}|${m}`, blocking: false, message: m });
    }
  }
  // Pay-period hours: once per person and period, on their first changed row in it.
  const firstInPeriod = new Map<string, Change>();
  for (const c of sorted) {
    const pp = input.periodOf(c.date);
    if (pp !== null && !firstInPeriod.has(`${c.staffId}|${pp}`)) firstInPeriod.set(`${c.staffId}|${pp}`, c);
  }
  for (const [k, c] of firstInPeriod) {
    const pp = k.slice(k.indexOf("|") + 1);
    const now = input.hoursCheck(c.staffId, pp, after);
    if (now !== null && now !== input.hoursCheck(c.staffId, pp, input.live)) {
      add(`${c.staffId}|${c.date}`, { kind: "hours", id: `hours|${c.staffId}|${pp}|${now}`, blocking: false, message: now });
    }
  }
  return out;
}
