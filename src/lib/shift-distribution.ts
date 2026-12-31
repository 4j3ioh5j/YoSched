// Card #1327: writes that decide how a load of shifts is distributed. Server only.
import type { Prisma } from "@/generated/prisma/client";
import { advisoryXactLock } from "@/lib/advisory-lock";
import { basisAfterSave, DISTRIBUTION_RULES, isDistributeBy, LOAD_FIELDS, loadBasis, shareLinkError, type BasisShift, type DistributionRule, type FollowedShift } from "@/lib/shift-share-link";

/**
 * One lock per schedule for everything that decides a load: which shifts are counted together, what they are distributed
 * by, and who has part of their FTE allocated to one of them. A person can't be allocated to a shift that is distributed
 * by unallocated FTE (each would depend on the other), so those saves run one after the other. Order: the
 * eligibility lock, then the person's rules lock, then this one, then rows. Read what you check only after taking it.
 */
export async function lockShiftDistribution(tx: Prisma.TransactionClient): Promise<void> {
  await advisoryXactLock(tx, "shift-distribution");
}

/** A save that is not made, with the plain words to answer. */
export class DistributionRefused extends Error {
  constructor(readonly status: 400 | 409, message: string) { super(message); }
}

type LoadShift = BasisShift & { id: string; code: string; shareLimit: boolean; shareWithShiftId: string | null; distributeBy: string | null; sortOrder: number } & Record<DistributionRule, boolean>;
const SELECT = {
  id: true, code: true, sortOrder: true, shareLimit: true, shareWithShiftId: true, distributeBy: true,
  shareAllDays: true, sharePreferredFirst: true, shareFewDaysFirst: true, shareExtraRequestsTie: true,
} as const;

/**
 * Before a shift is written: takes the lock, checks the link and returns the shifts as they are, for settleDistribution.
 * Null when the save says nothing about its load. `shiftId` null = a shift being created; its link was checked already.
 */
export async function openDistribution(tx: Prisma.TransactionClient, shiftId: string | null, data: Record<string, unknown>): Promise<LoadShift[] | null> {
  if (!LOAD_FIELDS.some((k) => k in data)) return null;
  await lockShiftDistribution(tx);
  if (shiftId !== null) {
    const problem = await shareLinkError(tx, shiftId, data);
    if (problem) throw new DistributionRefused(400, problem);
  }
  return tx.shiftType.findMany({ select: SELECT });
}

/**
 * After the shift is written from `data`, in the same transaction: gives every shift of its load one basis, and a shift
 * that just got a monthly share the distribution rules the others agree on. Throws DistributionRefused when the load would
 * become distributed by unallocated FTE while someone has part of their FTE allocated to it. Returns the other shifts it
 * changed.
 */
export async function settleDistribution(tx: Prisma.TransactionClient, shiftId: string, before: readonly LoadShift[] | null, data: Record<string, unknown>): Promise<FollowedShift[]> {
  if (!before) return [];
  const now = await tx.shiftType.findMany({ select: SELECT });
  const after = basisAfterSave(shiftId, before, now, isDistributeBy(data.distributeBy));
  if (!after) return [];
  const { load, basis } = after;
  const was = before.find((s) => s.id === shiftId), mine = now.find((s) => s.id === shiftId)!;

  const followed: FollowedShift[] = [];
  if (load.some((s) => s.shareLimit)) {
    for (const s of load) {
      if (s.distributeBy === basis) continue;
      await tx.shiftType.update({ where: { id: s.id }, data: { distributeBy: basis } });
      if (s.id !== shiftId) followed.push({ id: s.id, distributeBy: basis, was: s.distributeBy });
    }
    if (basis === "unallocated" && load.some((s) => before.some((b) => b.id === s.id) && loadBasis(s.id, before) !== "unallocated")) {
      const rows = await tx.staffAllocation.findMany({ where: { shiftTypeId: { in: load.map((s) => s.id) } }, select: { shiftTypeId: true, staff: { select: { initials: true } } } });
      if (rows.length > 0) {
        const who = load.map((s) => ({ code: s.code, people: rows.filter((r) => r.shiftTypeId === s.id).map((r) => r.staff.initials).sort() })).filter((x) => x.people.length > 0);
        throw new DistributionRefused(409, `Can't distribute by unallocated FTE: part of someone's FTE is allocated to ${who.map((x) => `${x.code} (${x.people.join(", ")})`).join(" and ")}. Remove that on the Staff page first.`);
      }
    }
  }

  if (mine.shareLimit && !was?.shareLimit) {
    const shared = now.filter((s) => s.id !== shiftId && s.shareLimit);
    const take = Object.fromEntries(DISTRIBUTION_RULES.filter((r) => shared.length > 0 && shared.every((s) => s[r] === shared[0][r])).map((r) => [r, shared[0][r]]));
    if (Object.keys(take).length > 0) await tx.shiftType.update({ where: { id: shiftId }, data: take });
  }
  return followed;
}
