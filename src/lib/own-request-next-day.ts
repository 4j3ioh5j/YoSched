// Card #1303: "The person's own requests can override this" — a setting of a shift that must be followed by a
// day off (ORC, say). Someone who asked for that shift AND for a working shift the day after gives up only
// their own day off, so the department may allow it: never, only when it approves, or automatically.
//
// This module is the one place that says when a pair of days qualifies. The scheduler, the Approve button and
// the grid's warnings all ask it. Pure: no prisma, next or fs.
import { type FollowRuleMap } from "./follow-rules";
import { coversDate, type PendingRequestMode, type ScheduleRequestData } from "./schedule-requests";

export const OWN_REQUEST_MODES = ["no", "approve", "auto"] as const;
export type OwnRequestMode = (typeof OWN_REQUEST_MODES)[number];

/** A stored or sent value; anything unknown reads as "no". */
export function parseOwnRequestMode(v: unknown): OwnRequestMode {
  return (OWN_REQUEST_MODES as readonly unknown[]).includes(v) ? (v as OwnRequestMode) : "no";
}

/** The error to answer 400 with, or null. Only checks the key when it is present. */
export function ownRequestFieldError(data: Record<string, unknown>): string | null {
  return "ownRequestsOverNext" in data && !(OWN_REQUEST_MODES as readonly unknown[]).includes(data.ownRequestsOverNext)
    ? "The person's own requests can override this must be No, Only when I approve or Automatically"
    : null;
}

export type OwnRequestShift = {
  id: string;
  isOffShift: boolean;
  isLeave?: boolean;
  weekendPaired?: boolean;
  ownRequestsOverNext?: string;
};

export type OwnRequestRules = {
  shiftOf: (id: string) => OwnRequestShift | undefined;
  followMap: FollowRuleMap;
  followerOf: (sourceId: string) => { shiftId: string; scope: string } | undefined;
};

/**
 * Can this shift have the setting at all? Only where what follows is a day off: a follow rule that allows
 * nothing but a day off, a required day off after each one, or both. A working day owed after a shift
 * (CALL -> ADM) is the department's, not the person's, to give up; a weekend pair is settled as a pair.
 */
export function ownRequestSettingApplies(rules: OwnRequestRules, sourceId: string): boolean {
  const source = rules.shiftOf(sourceId);
  if (!source || source.isOffShift || source.isLeave || source.weekendPaired) return false;
  const rule = rules.followMap.get(sourceId);
  if (rule && (rule.mode === "block" || [...rule.shiftIds].some((id) => !rules.shiftOf(id)?.isOffShift))) return false;
  const follower = rules.followerOf(sourceId);
  if (follower && (follower.scope !== "each_day" || !rules.shiftOf(follower.shiftId)?.isOffShift)) return false;
  return !!rule || !!follower;
}

/** The setting in force for a shift: its stored value, or "no" where the setting doesn't apply. */
export function ownRequestMode(rules: OwnRequestRules, sourceId: string): OwnRequestMode {
  const mode = parseOwnRequestMode(rules.shiftOf(sourceId)?.ownRequestsOverNext);
  return mode !== "no" && ownRequestSettingApplies(rules, sourceId) ? mode : "no";
}

export type OwnRequestPair = { mode: "approve" | "auto"; nextApproved: boolean };

/**
 * Did the person ask for BOTH `sourceId` on `date` and the working shift `nextId` on `nextDate` (the day
 * after), and does the source shift's setting let that stand? Null = no, the day off is owed as ever.
 * A pending request counts only where the department has pending requests in full force.
 */
export function ownRequestPair(
  rules: OwnRequestRules,
  requests: readonly ScheduleRequestData[],
  pendingMode: PendingRequestMode,
  staffId: string,
  date: string,
  sourceId: string,
  nextDate: string,
  nextId: string,
): OwnRequestPair | null {
  const mode = ownRequestMode(rules, sourceId);
  if (mode === "no") return null;
  const next = rules.shiftOf(nextId);
  if (!next || next.isOffShift || next.isLeave) return null;
  const asked = (d: string, shiftId: string) => requests.filter((r) =>
    r.staffId === staffId && r.kind === "REQUEST_SHIFT" && r.strength === "hard" && r.shiftTypeIds.includes(shiftId)
    && (r.status === "approved" || (r.status === "pending" && pendingMode === "full")) && coversDate(r, d));
  if (asked(date, sourceId).length === 0) return null;
  const wants = asked(nextDate, nextId);
  return wants.length === 0 ? null : { mode, nextApproved: wants.some((r) => r.status === "approved") };
}

const EPS = 1e-6;

/**
 * Which of the person's own days to give up so an extra requested day doesn't take them further from their
 * pay-period hours: every acceptable choice of none, one or two days, best first (closest to the target, then
 * fewest days, then the latest dates). Empty = no choice keeps them as close as they were.
 */
export function giveUpChoices(
  days: readonly { date: string; hours: number }[],
  hours: { before: number; after: number; target: number },
): string[][] {
  const { before, after, target } = hours;
  if (after - target <= Math.max(0, before - target) + EPS) return [[]];
  const sorted = [...days].filter((d) => d.hours > 0).sort((a, b) => b.date.localeCompare(a.date));
  const choices: { dates: string[]; off: number }[] = [];
  const add = (picked: { date: string; hours: number }[]) => {
    const off = Math.abs(after - picked.reduce((n, d) => n + d.hours, 0) - target);
    if (off <= Math.abs(before - target) + EPS) choices.push({ dates: picked.map((d) => d.date), off });
  };
  add([]);
  sorted.forEach((d, i) => {
    add([d]);
    for (const e of sorted.slice(i + 1)) add([d, e]);
  });
  return choices
    .sort((a, b) => (Math.abs(a.off - b.off) > EPS ? a.off - b.off : 0)
      || a.dates.length - b.dates.length
      || b.dates.join().localeCompare(a.dates.join()))
    .map((c) => c.dates);
}
