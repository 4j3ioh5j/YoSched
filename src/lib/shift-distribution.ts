// Card #1327: writes that decide how a load of shifts is distributed. Server only.
import type { Prisma } from "@/generated/prisma/client";
import { advisoryXactLock } from "@/lib/advisory-lock";

/**
 * One lock per schedule for everything that decides a load: which shifts are counted together, what they are distributed
 * by, and who has part of their FTE allocated to one of them. A person can't be allocated to a shift that is distributed
 * by unallocated FTE (each would depend on the other), so those saves run one after the other. Order: the
 * eligibility lock, then the person's rules lock, then this one, then rows. Read what you check only after taking it.
 */
export async function lockShiftDistribution(tx: Prisma.TransactionClient): Promise<void> {
  await advisoryXactLock(tx, "shift-distribution");
}
