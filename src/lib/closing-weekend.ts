// Card #1261: the closing weekend. When a run's last day is the first day of a weekend and a shift is
// worked as a weekend pair, the run gives both days to one person. The second day is the only date it
// writes past its end, so everything that day touches (the next pay period's cells and requests) is
// read as context. This file is the ONE rule for who can take that second day: the engine asks it while
// it chooses, and the save asks it again, under its locks, with the cells as they are then.

import { availableForShift, evaluateAvailability, type AvailabilityRule } from "./availability";
import { isShiftAllowedAfter, type FollowRuleMap } from "./follow-rules";
import { foldRequestsForDate, type FoldedRequests, type ScheduleRequestData } from "./schedule-requests";
import { addDays } from "./shift-balance";
import { evaluateShiftEligibility, isAtRollingMaximum, type ShiftEligibilityRule, type ShiftMinTarget } from "./shift-eligibility";
import { gapBreaks } from "./shift-gap";

/** What a run gets when it ends on the first day of a weekend (build-auto-schedule-input.ts). Read-only. */
export type ClosingInput = {
  /** The weekend's second day: the day after the run's last. */
  second: string;
  /** The last day read below. */
  through: string;
  /** The earliest day the first day's rules read: the day before it, and as far back as a minimum gap or count target reaches. */
  from: string;
  /** Saved cells from the second day on: everything to the end of its pay period and as far as a minimum gap or
   *  holiday rule reaches; past that only the shifts with a count target, as far as the longest one. */
  cells: { staffId: string; date: string; shiftTypeId: string; code: string; isLocked: boolean; source?: string }[];
  /** Approved and pending requests that touch those days. */
  requests: ScheduleRequestData[];
  /** Live: the run had reserved the second day and an edit gave the first day to someone else, so whoever
   *  holds the first day now is offered the second. */
  reserve?: boolean;
};

export type ClosingCell = { shiftTypeId: string; isLocked: boolean; source?: string };
export type ClosingPayPeriod = { startDate: string; endDate: string; targetHours: number };
export type ClosingStaff = {
  id: string;
  eligibleShiftTypeIds: string[];
  availabilityRules: AvailabilityRule[];
  shiftEligibilityRules?: ShiftEligibilityRule[];
  shiftMinimumTargets?: ShiftMinTarget[];
};
export type ClosingShift = {
  id: string;
  code: string;
  isLeave: boolean;
  isOffShift: boolean;
  ignoresWorkingDays: boolean;
  minGapDays?: number | null;
  minGapStrength?: string;
};

/** What the rule reads. Cells are asked for one at a time, so the engine answers from its grid and the save from the database. */
export type ClosingWorld = {
  /** The weekend's second day: the day after the run's last. */
  second: string;
  shifts: ReadonlyMap<string, ClosingShift>;
  payPeriods: readonly ClosingPayPeriod[];
  /** The pay periods a rolling maximum is judged over (they reach further back than the run). */
  targetPeriods: readonly { startDate: string; endDate: string }[];
  followRules: FollowRuleMap;
  /** `counts`: whether that day counts toward the person's limits for its shift. */
  followerOf: (shiftId: string) => { followerShiftId: string; counts: boolean } | undefined;
  isHoliday: (date: string) => boolean;
  /** Approved and pending requests that reach past the run. */
  requests: ScheduleRequestData[];
  pendingMode: "off" | "soft" | "full";
  requestsBeatWeekdays: boolean;
  /** Most people on this shift that day (null = no limit). */
  capOf: (shiftId: string, date: string) => number | null | undefined;
  /** Any person's cell on any date: the run's own cells, history, and the days after the run. */
  cellAt: (staffId: string, date: string) => ClosingCell | undefined;
  staffIds: readonly string[];
  /** The person's counting dates of a shift, near enough to matter to a rolling maximum. */
  datesOf: (staffId: string, shiftId: string) => string[];
  /** Hours a cell counts toward the person's target. */
  hours: (staffId: string, shiftId: string, date: string) => number;
  targetHours: (staff: ClosingStaff, period: ClosingPayPeriod) => number;
};

const isAway = (w: ClosingWorld, shiftId: string): boolean => {
  const s = w.shifts.get(shiftId);
  return !!s && (s.isLeave || s.isOffShift);
};
const foldOn = (w: ClosingWorld, staffId: string, date: string): FoldedRequests =>
  foldRequestsForDate(w.requests, staffId, date, (id) => isAway(w, id), w.pendingMode);

/** A day off the scheduler itself put there: the one kind of cell the second day may replace. */
export function isReplaceable(shifts: ReadonlyMap<string, ClosingShift>, cell: ClosingCell): boolean {
  return cell.source === "auto" && !cell.isLocked && shifts.get(cell.shiftTypeId)?.isOffShift === true;
}

/** The people whose second day is this shift already: saved there, or asked for and approved. */
export function secondDayHolders(w: ClosingWorld, shiftId: string): string[] {
  return w.staffIds.filter((id) => {
    if (w.cellAt(id, w.second)?.shiftTypeId === shiftId) return true;
    return w.requests.some((r) => r.staffId === id && r.status === "approved" && r.kind === "REQUEST_SHIFT" && r.strength === "hard"
      && r.startDate <= w.second && r.endDate >= w.second && r.shiftTypeIds.includes(shiftId));
  });
}

/** Requests, eligibility, availability and the day's Max for one day of the weekend, or null when all allow it. */
function dayBlock(w: ClosingWorld, p: ClosingStaff, st: ClosingShift, day: string): string | null {
  const asked = foldOn(w, p.id, day);
  if (asked.forbidWorking || asked.leaveShiftTypeId || asked.forbiddenShiftIds.has(st.id)) return "asked not to work that day";
  if (asked.forcedShiftIds.size > 0 && !asked.forcedShiftIds.has(st.id)) return "asked for another shift that day";
  if (!p.eligibleShiftTypeIds.includes(st.id)) return `not eligible for ${st.code}`;
  const rule = evaluateShiftEligibility(p.shiftEligibilityRules ?? [], st.id, day, [...w.payPeriods]);
  if (rule !== null && !rule.eligible) return `not eligible for ${st.code} that day`;
  if (!st.ignoresWorkingDays && !availableForShift(p.availabilityRules, day, [...w.payPeriods], (id, d) => isWorking(w, id, d), w.requestsBeatWeekdays && asked.forcedShiftIds.has(st.id))) return "not available that day";
  if (isFull(w, st.id, day, p.id)) return `Max for ${st.code} that day already reached`;
  return null;
}
const isWorking = (w: ClosingWorld, id: string, d: string): boolean => { const c = w.cellAt(id, d); return !!c && !isAway(w, c.shiftTypeId); };
const isFull = (w: ClosingWorld, shiftId: string, day: string, except: string): boolean => {
  const cap = w.capOf(shiftId, day);
  return cap != null && w.staffIds.filter((id) => id !== except && w.cellAt(id, day)?.shiftTypeId === shiftId).length >= cap;
};

/** Is the person at a hard maximum for `st` on `day`, with the shift also worked on the days in `also`? */
function atMost(w: ClosingWorld, p: ClosingStaff, st: ClosingShift, day: string, also: readonly string[]): boolean {
  const held = [...new Set([...w.datesOf(p.id, st.id), ...also])].filter((d) => d !== day);
  return (p.shiftMinimumTargets ?? []).some((t) => t.shiftTypeId === st.id && t.maxCount != null && (t.strength ?? "rule") === "rule"
    && isAtRollingMaximum(t, day, held, [...w.targetPeriods]));
}
/** Does adding `days` of `st` (in order) to what the person has break a hard minimum gap that held before? */
function tooClose(w: ClosingWorld, p: ClosingStaff, st: ClosingShift, days: readonly string[], before: (d: string) => boolean): boolean {
  if (st.minGapStrength !== "rule" || st.minGapDays == null || st.minGapDays < 2) return false;
  const n = Math.floor(st.minGapDays), from = days[0], to = days[days.length - 1];
  const was = gapBreaks(before, from, to, n);
  return [...gapBreaks((d) => days.includes(d) || before(d), from, to, n)].some((pair) => !was.has(pair));
}
const holds = (w: ClosingWorld, p: ClosingStaff, st: ClosingShift) => (d: string): boolean => w.cellAt(p.id, d)?.shiftTypeId === st.id;

/**
 * Why this person can't work `st` on both days of the closing weekend, or null when they can. Every hard rule is
 * read with both days in place. The engine asks it to choose, the save asks it again: the same question, so the
 * save never refuses what the engine may propose, and a day changed in between is caught on either side.
 */
export function closingPairBlock(w: ClosingWorld, p: ClosingStaff, st: ClosingShift): string | null {
  const first = addDays(w.second, -1), both = [first, w.second];
  const own = dayBlock(w, p, st, first);
  if (own) return own;
  const prev = w.cellAt(p.id, addDays(first, -1));
  if (prev && !isShiftAllowedAfter(w.followRules, prev.shiftTypeId, st.id, st.isOffShift)) return `${st.code} can't follow ${w.shifts.get(prev.shiftTypeId)?.code ?? "the day before"}`;
  if (atMost(w, p, st, first, both)) return `at their most ${st.code}`;
  const has = holds(w, p, st);
  if (tooClose(w, p, st, both, (d) => d !== first && has(d))) return `too close to another ${st.code}`;
  return secondDayBlock(w, p, st);
}

/**
 * Why this person can't work `st` on the second day after working it on the first, or null when they
 * can. The first day itself is closingPairBlock's to judge. Someone who has the shift there already can.
 */
export function secondDayBlock(w: ClosingWorld, p: ClosingStaff, st: ClosingShift): string | null {
  const day = w.second, first = addDays(day, -1), after = addDays(day, 1);
  const there = w.cellAt(p.id, day);
  if (there?.shiftTypeId === st.id) return null;
  if (there && !isReplaceable(w.shifts, there)) return "already has something that day";

  // A period we don't know can't be shown to have room.
  const period = w.payPeriods.find((pp) => day >= pp.startDate && day <= pp.endDate);
  if (!period) return "the next pay period isn't set up yet";

  const own = dayBlock(w, p, st, day);
  if (own) return own;

  if (!isShiftAllowedAfter(w.followRules, st.id, st.id, st.isOffShift)) return `${st.code} can't follow ${st.code}`;
  const next = w.cellAt(p.id, after);
  const nextShift = next ? w.shifts.get(next.shiftTypeId) : undefined;
  const nextFixed = !!next && !isReplaceable(w.shifts, next);
  if (nextFixed && nextShift && !isShiftAllowedAfter(w.followRules, st.id, nextShift.id, nextShift.isOffShift)) return `${nextShift.code} on ${after} can't follow ${st.code}`;

  if (atMost(w, p, st, day, [first])) return `at their most ${st.code}`;
  if (tooClose(w, p, st, [first, day], holds(w, p, st))) return `too close to another ${st.code}`;

  // The day owed after the weekend: there already, or still able to land. None is owed on a holiday.
  let followerHours = 0;
  const owed = w.followerOf(st.id), follower = w.shifts.get(owed?.followerShiftId ?? "");
  if (follower && next?.shiftTypeId !== follower.id) {
    const works = !follower.isOffShift && !follower.isLeave;
    if (nextFixed) return `no room for ${follower.code} on ${after}`;
    if (works && !w.isHoliday(after)) {
      const wish = foldOn(w, p.id, after);
      if (wish.forbidWorking || wish.leaveShiftTypeId || wish.forbiddenShiftIds.has(follower.id)) return `asked not to work on ${after}, the day of ${follower.code}`;
      if (!p.eligibleShiftTypeIds.includes(follower.id)) return `not eligible for ${follower.code}`;
      const rule = evaluateShiftEligibility(p.shiftEligibilityRules ?? [], follower.id, after, [...w.payPeriods]);
      if (rule !== null && !rule.eligible) return `not eligible for ${follower.code} on ${after}`;
      if (owed!.counts && atMost(w, p, follower, after, [])) return `at their most ${follower.code}`;
      if (tooClose(w, p, follower, [after], holds(w, p, follower))) return `${follower.code} on ${after} too close to another`;
      if (!evaluateAvailability(p.availabilityRules, after, [...w.payPeriods], (id, d) => isWorking(w, id, d)).available) return `not available on ${after} for ${follower.code}`;
      if (isFull(w, follower.id, after, p.id)) return `Max for ${follower.code} on ${after} already reached`;
      if (after <= period.endDate) followerHours = w.hours(p.id, follower.id, after);
    }
  }

  const added = w.hours(p.id, st.id, day) + followerHours;
  const target = w.targetHours(p, period);
  if (added > 0 && target > 0) {
    let has = 0;
    for (let d = period.startDate; d <= period.endDate; d = addDays(d, 1)) { const c = w.cellAt(p.id, d); if (c) has += w.hours(p.id, c.shiftTypeId, d); }
    if (has + added > target + 1e-9) return "their next pay period is already full";
  }
  return null;
}
