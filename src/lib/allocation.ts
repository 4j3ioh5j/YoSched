// Card #1327: the part of a person's FTE that is set aside for work shifts, and what is left (their unallocated FTE).
// Pure and browser-safe; the only place that decides which rows count. Percentages are of the person's own FTE.
import { sharesOf } from "./shift-balance";
import { DISTRIBUTE_BY, loadBasis, type BasisShift, type DistributeBy } from "./shift-share-link";

export type AllocationRow = { shiftTypeId: string; percent: number };
export type AllocationShift = BasisShift & { code: string; category: string; isLeave: boolean; isOffShift: boolean };

/** Rounding of a stored percentage: 58.3333 for 35% of a 1.0 FTE at 0.6. */
const STORED = 10_000;
const SLACK = 0.001; // three thirds are 99.9999
const roundTo = (n: number, unit: number) => Math.round(n * unit) / unit;

/** "% of a 1.0 FTE" for a percentage of the person's own FTE, as shown (two decimals). */
export const ofFullFte = (percent: number, fte: number): number => roundTo(percent * fte, 100);
/** The stored percentage of the person's own FTE for a typed "% of a 1.0 FTE". Null when they have no FTE. */
export function ofOwnFte(percentOfFull: number, fte: number): number | null {
  if (!(fte > 0)) return null;
  const p = percentOfFull / fte;
  return p > 100 && p <= 100 + SLACK ? 100 : roundTo(p, STORED);
}

/** Why a row on this shift does not count, or null when it does. */
export function whyNotCounted(shiftTypeId: string, shifts: readonly AllocationShift[]): "gone" | "not-work" | "distributed" | null {
  const st = shifts.find((s) => s.id === shiftTypeId);
  if (!st) return "gone";
  if (st.category !== "work" || st.isLeave || st.isOffShift) return "not-work";
  // Its own share would come out of what is left after itself.
  return loadBasis(shiftTypeId, shifts) === "unallocated" ? "distributed" : null;
}

/** The allocated part of the person's FTE, 0 to 1. `fte` null = their employment type has no FTE %. */
export function allocatedPart(rows: readonly AllocationRow[], fte: number | null, shifts: readonly AllocationShift[]): number {
  if (fte === null) return 0;
  const sum = rows.reduce((n, r) => n + (whyNotCounted(r.shiftTypeId, shifts) === null ? r.percent : 0), 0);
  return Math.min(1, Math.max(0, sum >= 100 - SLACK ? 1 : sum / 100));
}

/** Is any load distributed by unallocated FTE? Only then does fairness look at allocations. */
export const usesUnallocated = (shifts: readonly BasisShift[]): boolean => shifts.some((s) => loadBasis(s.id, shifts) === "unallocated");

/** What a person counts for in a load with this basis. 0 = all of their FTE is allocated, so they are owed nothing. No FTE counts as 1. */
export function distributionWeight(basis: DistributeBy, fte: number, allocated: number): number {
  if (basis === "head" || !(fte > 0)) return 1;
  return basis === "unallocated" ? fte * (1 - allocated) : fte;
}

export type PersonShare = { id: string; initials: string; fte: number; unallocated: number; share: Record<DistributeBy, number> };
/** Each person's part (0 to 1) of a shift these people can take, for every way to distribute it. */
export function distributionShares(people: readonly { id: string; initials: string; fte: number; allocated: number }[]): PersonShare[] {
  const by = Object.fromEntries(DISTRIBUTE_BY.map((b) => [b, sharesOf(people.map((p) => ({ id: p.id, weight: distributionWeight(b, p.fte, p.allocated) })))])) as Record<DistributeBy, Map<string, number>>;
  return people.map((p) => ({
    id: p.id, initials: p.initials, fte: p.fte, unallocated: p.fte * (1 - p.allocated),
    share: Object.fromEntries(DISTRIBUTE_BY.map((b) => [b, by[b].get(p.id) ?? 0])) as Record<DistributeBy, number>,
  }));
}

export type AllocationProblem = { status: 400 | 409; error: string };

/**
 * What is wrong with a person's list, or null. Only new and changed rows are judged on their shift: a row that stopped
 * counting since it was saved never blocks another edit.
 */
export function allocationProblem(rows: readonly AllocationRow[], stored: readonly AllocationRow[], usesFte: boolean, shifts: readonly AllocationShift[]): AllocationProblem | null {
  const was = new Map(stored.map((r) => [r.shiftTypeId, r.percent]));
  const changed = rows.filter((r) => was.get(r.shiftTypeId) !== r.percent);
  const code = (id: string) => shifts.find((s) => s.id === id)?.code ?? "?";
  if (new Set(rows.map((r) => r.shiftTypeId)).size < rows.length) return { status: 400, error: "A shift can be allocated only once." };
  if (changed.length === 0) return null;
  if (!usesFte) return { status: 400, error: "This employment type has no FTE, so there is nothing to allocate." };
  for (const r of changed) {
    if (!(r.percent > 0 && r.percent <= 100)) return { status: 400, error: `${code(r.shiftTypeId)}: enter a percentage above 0 and at most 100.` };
    const why = whyNotCounted(r.shiftTypeId, shifts);
    if (why === "gone") return { status: 409, error: "A shift in Allocated time no longer exists. Reload the page and try again." };
    if (why === "not-work") return { status: 400, error: `${code(r.shiftTypeId)} is not a work shift, so it can't be allocated.` };
    if (why === "distributed") return { status: 409, error: `${code(r.shiftTypeId)} is distributed by unallocated FTE, so it can't be allocated to a person.` };
  }
  const sum = rows.reduce((n, r) => n + r.percent, 0);
  if (sum > 100 + SLACK) return { status: 400, error: `These add up to ${roundTo(sum, 100)}% of their FTE. The most is 100%.` };
  return null;
}
