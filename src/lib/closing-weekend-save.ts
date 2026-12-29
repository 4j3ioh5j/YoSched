// Card #1261: saving a run's closing weekend. The two days are saved together or not at all: under the date
// locks the server reads the same input again, lays the batch over the saved cells and asks the rule the engine
// asked (closing-weekend.ts). A pair that no longer holds is left out with its reason; the rest is saved.
// The pair is worked out from the run's range and the settings, never from a mark the browser sends.

import { closingWorldOf, type AutoScheduleInput } from "./auto-scheduler";
import { closingPairBlock, isReplaceable, type ClosingCell } from "./closing-weekend";
import { addDays } from "./shift-balance";

export type BatchCell = { staffId: string; date: string; shiftTypeId: string };
export type RefusedPair = { staffId: string; shiftTypeId: string; first: string; second: string; why: string };

const keyOf = (staffId: string, date: string): string => `${staffId}:${date}`;

/** The batch's cells on the closing weekend's second day, for shifts worked as a pair. */
export function closingCellsIn(input: AutoScheduleInput, batch: readonly BatchCell[]): BatchCell[] {
  const paired = new Set(input.shiftTypes.filter((s) => s.weekendPaired).map((s) => s.id));
  return input.closing ? batch.filter((s) => s.date === input.closing!.second && paired.has(s.shiftTypeId)) : [];
}

/** Every date the check reads, for the locks. */
export function closingLockDates(input: AutoScheduleInput): string[] {
  const out = new Set(input.dates);
  if (input.closing) for (let d = input.closing.from; d <= input.closing.through; d = addDays(d, 1)) out.add(d);
  return [...out];
}

/** `refused`: pairs that can't be saved now. `settled`: second days that already hold their shift (nothing to write). */
export function checkClosingPairs(input: AutoScheduleInput, batch: readonly BatchCell[], locked: ReadonlySet<string>): { refused: RefusedPair[]; settled: Set<string> } {
  const refused: RefusedPair[] = [], settled = new Set<string>();
  const wanted = closingCellsIn(input, batch), closing = input.closing;
  if (!closing || wanted.length === 0) return { refused, settled };
  const first = addDays(closing.second, -1);

  const cells = new Map<string, ClosingCell>();
  for (const a of [...input.historicalAssignments, ...(input.targetContext ?? []), ...closing.cells, ...input.existingAssignments]) cells.set(keyOf(a.staffId, a.date), a);
  const saved = new Map(cells);
  for (const s of batch) if (s.date !== closing.second && !locked.has(keyOf(s.staffId, s.date))) cells.set(keyOf(s.staffId, s.date), { shiftTypeId: s.shiftTypeId, isLocked: false, source: "auto" });
  const world = closingWorldOf(input, closing, {
    cellAt: (id, d) => cells.get(keyOf(id, d)),
    datesOf: (id, stId) => [...cells].filter(([k, c]) => c.shiftTypeId === stId && k.startsWith(`${id}:`)).map(([k]) => k.slice(id.length + 1)),
  });

  for (const s of wanted) {
    const p = input.staff.find((x) => x.id === s.staffId), st = input.shiftTypes.find((x) => x.id === s.shiftTypeId)!;
    const key = keyOf(s.staffId, closing.second), there = saved.get(key);
    let why: string | null;
    if (!p) why = "no longer on the schedule";
    else if (cells.get(keyOf(p.id, first))?.shiftTypeId !== st.id) why = `${st.code} on ${first} is no longer theirs`;
    else why = closingPairBlock(world, p, st);
    if (why !== null) {
      refused.push({ staffId: s.staffId, shiftTypeId: st.id, first, second: closing.second, why });
      // The first day goes back to what is saved, for the pairs judged after this one.
      const k = keyOf(s.staffId, first), was = saved.get(k);
      if (was) cells.set(k, was); else cells.delete(k);
    } else if (there && !isReplaceable(world.shifts, there)) settled.add(key);
    else cells.set(key, { shiftTypeId: st.id, isLocked: false, source: "auto" });
  }
  return { refused, settled };
}
