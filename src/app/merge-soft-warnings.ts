/**
 * Card #611 slice 4: the merge review's everyday warnings, from the grid's own checks run on the
 * WHOLE proposed schedule (live cells plus every picked change). Only warnings the picks ADD are
 * shown, each on the row whose change caused it (the changed day or a day beside it).
 */
export type GridCell = { shiftTypeId: string; code: string };
export type Change = { staffId: string; date: string; shiftTypeId: string | null };
type Check = (staffId: string, date: string, map: ReadonlyMap<string, GridCell>) => string[];

const gridKey = (staffId: string, date: string) => `${staffId}:${date}`;
function addDays(date: string, n: number): string {
  return new Date(Date.parse(`${date}T12:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
}

export function proposedMap(live: ReadonlyMap<string, GridCell>, changes: readonly Change[], codeOf: (id: string) => string): Map<string, GridCell> {
  const m = new Map(live);
  for (const c of changes) {
    if (c.shiftTypeId === null) m.delete(gridKey(c.staffId, c.date));
    else m.set(gridKey(c.staffId, c.date), { shiftTypeId: c.shiftTypeId, code: codeOf(c.shiftTypeId) });
  }
  return m;
}

/** "staffId|date" of each change → the new warnings it brings. */
export function newWarnings(live: ReadonlyMap<string, GridCell>, changes: readonly Change[], check: Check, codeOf: (id: string) => string): Map<string, string[]> {
  const after = proposedMap(live, changes, codeOf);
  const out = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const c of changes) {
    const found: string[] = [];
    for (const d of [addDays(c.date, -1), c.date, addDays(c.date, 1)]) {
      const was = new Set(check(c.staffId, d, live));
      for (const w of check(c.staffId, d, after)) {
        const id = `${c.staffId}|${d}|${w}`;
        if (!was.has(w) && !seen.has(id)) { seen.add(id); found.push(w); }
      }
    }
    if (found.length) out.set(`${c.staffId}|${c.date}`, found);
  }
  return out;
}
