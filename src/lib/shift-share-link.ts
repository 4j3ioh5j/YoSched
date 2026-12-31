// Card #1261: the settings that share a shift out by FTE, on the shift type:
//   shareLimit          "Share by FTE" (a goal since card #1264; the column keeps its first name)
//   shareWithShiftId    "Count together with": the two shifts are one load. The group is every shift linked
//                       to another in either direction, so the link is set on one of them only.
//   shareRequestsOver   "Requests can go over the share"
//   pairedWeekendCount  "Count a paired weekend as": 1 or 2
//   Card #1266, all off by default:
//   shareAllDays           "Share over the whole month"
//   sharePreferredFirst    "Preferred numbers come before the share"
//   shareFewDaysFirst      "People with few possible days go first"
//   shareExtraRequestsTie  "Extra requested shifts don't count later"
//   singleForHours         "Allow a single one to fix hours" (a shift that comes in groups, shared by FTE or not)
// The link is an id with no foreign key: writes check it here, and readers ignore one that is gone.
import type { Prisma } from "@/generated/prisma/client";

/** The error to answer 400 with, or null. Only checks the keys that are present. */
export function shareFieldsError(data: Record<string, unknown>): string | null {
  for (const [key, label] of [
    ["shareLimit", "Share by FTE"], ["shareRequestsOver", "Requests can go over the share"],
    ["shareAllDays", "Share over the whole month"], ["sharePreferredFirst", "Preferred numbers come before the share"],
    ["shareFewDaysFirst", "People with few possible days go first"], ["shareExtraRequestsTie", "Extra requested shifts don't count later"],
    ["singleForHours", "Allow a single one to fix hours"],
  ] as const) {
    if (key in data && typeof data[key] !== "boolean") return `${label} must be on or off`;
  }
  if ("shareWithShiftId" in data && data.shareWithShiftId !== null && (typeof data.shareWithShiftId !== "string" || data.shareWithShiftId === "")) {
    return "Count together with must be a shift or nothing";
  }
  if ("pairedWeekendCount" in data && data.pairedWeekendCount !== 1 && data.pairedWeekendCount !== 2) {
    return "Count a paired weekend as must be One shift or Two shifts";
  }
  return null;
}

/**
 * Checks "Count together with" inside the transaction that writes it: not the shift itself, and a shift
 * that exists. The linked row is held (FOR KEY SHARE) until the write commits, so it can't be deleted in
 * between. Takes no lock when the link is absent or empty.
 */
export async function shareLinkError(tx: Prisma.TransactionClient, shiftId: string, data: Record<string, unknown>): Promise<string | null> {
  const link = data.shareWithShiftId;
  if (typeof link !== "string") return null;
  if (link === shiftId) return "A shift can't be counted together with itself";
  const rows = await tx.$queryRaw<{ id: string }[]>`SELECT "id" FROM "shift_types" WHERE "id" = ${link} FOR KEY SHARE`;
  return rows.length > 0 ? null : "The shift to count together with no longer exists. Reload the page and choose again.";
}

/**
 * For a delete: locks the shift's row, then returns the code of a shift that is counted together with
 * it, or null. A save adding such a link at the same moment is either seen here or finds the shift gone.
 */
export async function shareLinkedCode(tx: Prisma.TransactionClient, shiftId: string): Promise<string | null> {
  await tx.$queryRaw`SELECT "id" FROM "shift_types" WHERE "id" = ${shiftId} FOR UPDATE`;
  const linked = await tx.shiftType.findFirst({ where: { shareWithShiftId: shiftId, id: { not: shiftId } }, orderBy: { code: "asc" }, select: { code: true } });
  return linked?.code ?? null;
}

/**
 * A shift whose length only fits whole fill days in groups: how many make a group (1 = any number fits).
 * Two 12 h shifts are three 8 h days, and one alone fits no number of them: 12 h shifts come in pairs.
 */
export function shiftGroupSize(hours: number, fillHours: number): number {
  const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
  const extra = fillHours > 0 ? hours - fillHours : 0;
  return extra > 0 ? fillHours / gcd(extra, fillHours) : 1;
}

type ShareShift = { id: string; shareWithShiftId?: string | null };

/** Card #1327: what a load's monthly share is divided by. */
export const DISTRIBUTE_BY = ["unallocated", "total", "head"] as const;
export type DistributeBy = (typeof DISTRIBUTE_BY)[number];
export const isDistributeBy = (v: unknown): v is DistributeBy => DISTRIBUTE_BY.includes(v as DistributeBy);

export type BasisShift = ShareShift & { shareLimit?: boolean; distributeBy?: string | null; sortOrder?: number };

/**
 * Card #1327: the ONE basis of the load this shift belongs to, or null for the department's setting. Linked shifts are
 * one load, so every one of them uses the answer, also one with no monthly share of its own. Saves keep the members
 * equal; if a restore or an older build left them different, the first with a monthly share decides for the whole load.
 * Null too when nothing in the load has a monthly share.
 */
export function loadBasis(shiftId: string, shifts: readonly BasisShift[]): DistributeBy | null {
  const ids = new Set([shiftId, ...shareGroupIds(shiftId, shifts)]);
  const limited = shifts.filter((s) => ids.has(s.id) && s.shareLimit)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const by = limited[0]?.distributeBy;
  return isDistributeBy(by) ? by : null;
}

/** The other shifts counted as one load with this one (links in either direction, followed through). */
export function shareGroupIds(shiftId: string, shifts: readonly ShareShift[]): string[] {
  const ids = new Set(shifts.map((s) => s.id));
  const near = new Map<string, Set<string>>();
  const join = (a: string, b: string) => near.set(a, (near.get(a) ?? new Set<string>()).add(b));
  for (const s of shifts) {
    if (!s.shareWithShiftId || s.shareWithShiftId === s.id || !ids.has(s.shareWithShiftId)) continue;
    join(s.id, s.shareWithShiftId);
    join(s.shareWithShiftId, s.id);
  }
  const seen = new Set([shiftId]);
  for (const id of seen) for (const n of near.get(id) ?? []) seen.add(n); // a Set grows while it is walked
  seen.delete(shiftId);
  return shifts.filter((s) => seen.has(s.id)).map((s) => s.id);
}
