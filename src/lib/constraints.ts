import { isWeekendDow } from "./scheduler-tuning";
import { FollowRuleMap, isShiftAllowedAfter } from "./follow-rules";
import { checkRequestConflict, type ScheduleRequestData } from "./schedule-requests";
import { ownRequestPair, type OwnRequestRules } from "./own-request-next-day";
import { ruleToWhen } from "./recurrence";
import { staffPpTarget } from "./fte";

export type Warning = {
  type:
    | "understaffed"
    | "post-shift"
    | "non-working-day"
    | "over-hours"
    | "under-hours"
    | "shift-count"
    | "request-violation"
    | "holiday-rule"; // card #210: a holiday rule's days are held by different people
  message: string;
};

// Pay-period hour divergence is treated as STRICT: any difference from the
// target fires. This epsilon only swallows floating-point noise (e.g. a target
// of 72.0000001), never a real over/under. Mute-key rounding (roundPPHours)
// uses the same precision so a muted alert stays muted across recomputation.
export const PP_HOURS_EPSILON = 0.001;

// Round a pay-period hour figure to the epsilon's precision (3 dp). Used for the
// human-facing message AND the value-bearing mute key, so both are deterministic.
export function roundPPHours(n: number): number {
  return Math.round(n * 1000) / 1000;
}

type ShiftType = {
  id: string;
  code: string;
  defaultHours: number;
  countsTowardFte: boolean;
  isOffShift: boolean;
  ignoresWorkingDays: boolean;
  isLeave?: boolean;
  weekendPaired?: boolean;
  ownRequestsOverNext?: string; // card #1303
};

type AvailabilityRuleData = {
  type: string;
  strength: string;
  whenKind?: string | null;
  whenDays?: number[] | null;
  whenPpWeek?: number | null;
  whenOrds?: number[] | null;
  whenCycleUnit?: string | null;
  whenCycleN?: number | null;
  whenCycleOffset?: number | null;
};

type Staff = {
  id: string;
  initials: string;
  /** Card #71: null when the person's employment type has no FTE % (resolved by src/lib/fte.ts). */
  ftePercentage: number | null;
  /** Card #71: fixed hours per pay period (types without an FTE %), else null/absent. */
  fixedHoursPerPp?: number | null;
  availabilityRules: AvailabilityRuleData[];
};

type PayPeriod = {
  startDate: string;
  endDate: string;
  targetHours: number;
};

type StaffingMinimum = {
  role: string;
  dayType: string;
  minimumCount: number;
};

type StaffingRequirement = {
  shiftTypeId: string; // Staffing Rules are linked to the shift's id, not its code
  dayKey: string;
  minCount: number;
};

type AssignmentLookup = {
  get(key: string): { shiftTypeId: string; code: string } | undefined;
};

function toDateStr(d: Date): string {
  return d.toISOString().split("T")[0];
}

function parseDate(s: string): Date {
  return new Date(s + "T12:00:00");
}

function prevDateStr(dateStr: string): string {
  const d = parseDate(dateStr);
  d.setDate(d.getDate() - 1);
  return toDateStr(d);
}

function nextDateStr(dateStr: string): string {
  const d = parseDate(dateStr);
  d.setDate(d.getDate() + 1);
  return toDateStr(d);
}

// Card #215: the weekend is the Settings value (its first day and the next).
function getDayType(dateStr: string, holidaySet: Set<string>, weekendStartDow: number): string {
  if (holidaySet.has(dateStr)) return "holiday";
  return isWeekendDow(parseDate(dateStr).getDay(), weekendStartDow) ? "weekend" : "weekday";
}

export function checkCellWarnings({
  staffId,
  date,
  shiftTypeId,
  staff,
  shiftTypeMap,
  assignmentMap,
  allStaff,
  holidaySet,
  followRuleMap,
  scheduleRequests,
  requiredFollowers,
}: {
  staffId: string;
  date: string;
  shiftTypeId: string | null;
  staff: Staff;
  shiftTypeMap: Map<string, ShiftType>;
  assignmentMap: AssignmentLookup;
  allStaff: Staff[];
  holidaySet: Set<string>;
  /** Card #208: unused (never was read here); kept optional for older callers. */
  staffingMins?: StaffingMinimum[];
  followRuleMap?: FollowRuleMap;
  scheduleRequests?: ScheduleRequestData[]; // approved requests for this staff (optional)
  /** Card #1303: needed to know whether a shift's "own requests can override this" is in force; missing = it isn't. */
  requiredFollowers?: { sourceShiftId: string; followerShiftId: string; scope: string }[];
}): Warning[] {
  const warnings: Warning[] = [];
  if (!shiftTypeId) return warnings;

  const st = shiftTypeMap.get(shiftTypeId);
  if (!st) return warnings;

  const dow = parseDate(date).getDay();

  // Non-working day
  // Weekday coverage via the WHEN model (legacy ignored the occurrence
  // qualifier, so match on weekday coverage only): a hard/available rule whose
  // recurrence covers this weekday means it's a normal working day.
  const hasWorkRule = staff.availabilityRules.some((r) => {
    if (r.type !== "available" || r.strength !== "rule") return false;
    const days = ruleToWhen(r).daysOfWeek;
    return days.length === 0 || days.includes(dow);
  });
  if (!hasWorkRule && !st.isOffShift && !st.ignoresWorkingDays) {
    warnings.push({
      type: "non-working-day",
      message: `${staff.initials} doesn't normally work on ${["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][dow]}s`,
    });
  }

  // Card #1303: both days were asked for and approved, and the first shift's setting lets that stand.
  const ownRules: OwnRequestRules | null = followRuleMap && requiredFollowers ? {
    shiftOf: (id) => shiftTypeMap.get(id),
    followMap: followRuleMap,
    followerOf: (id) => { const f = requiredFollowers.find((r) => r.sourceShiftId === id); return f && { shiftId: f.followerShiftId, scope: f.scope }; },
  } : null;
  const ownPair = (day: string, sourceId: string, nextDay: string, nextId: string): boolean =>
    !!ownRules && ownRequestPair(ownRules, scheduleRequests ?? [], "off", staffId, day, sourceId, nextDay, nextId) !== null;

  // Follow rules: check if PREVIOUS day's shift restricts what can follow
  const prevDate = prevDateStr(date);
  const prevAssignment = assignmentMap.get(`${staffId}:${prevDate}`);
  if (prevAssignment && followRuleMap) {
    const prevSt = shiftTypeMap.get(prevAssignment.shiftTypeId);
    if (prevSt && !isShiftAllowedAfter(followRuleMap, prevAssignment.shiftTypeId, shiftTypeId!, st.isOffShift)
      && !ownPair(prevDate, prevAssignment.shiftTypeId, date, shiftTypeId)) {
      warnings.push({
        type: "post-shift",
        message: `${st.code} cannot follow ${prevSt.code} — ${staff.initials} had ${prevSt.code} yesterday`,
      });
    }
  }

  // Follow rules: check if THIS shift restricts what can follow and NEXT day violates it
  if (followRuleMap?.has(shiftTypeId!)) {
    const nextDate = nextDateStr(date);
    const nextAssignment = assignmentMap.get(`${staffId}:${nextDate}`);
    if (nextAssignment) {
      const nextSt = shiftTypeMap.get(nextAssignment.shiftTypeId);
      if (nextSt && !isShiftAllowedAfter(followRuleMap, shiftTypeId!, nextAssignment.shiftTypeId, nextSt.isOffShift)
        && !ownPair(date, shiftTypeId, nextDate, nextAssignment.shiftTypeId)) {
        warnings.push({
          type: "post-shift",
          message: `${nextSt.code} cannot follow ${st.code} — ${staff.initials} has ${nextSt.code} tomorrow`,
        });
      }
    }
  }

  // Schedule requests: flag where this assignment contradicts an approved hard
  // request (off / leave / negated shift / wanted-a-different-shift).
  if (scheduleRequests && scheduleRequests.length > 0) {
    const conflicts = checkRequestConflict({
      requests: scheduleRequests,
      staffId,
      date,
      assignedShiftTypeId: shiftTypeId,
      isOffShift: st.isOffShift,
      codeOf: (id) => shiftTypeMap.get(id)?.code ?? id,
    });
    for (const c of conflicts) {
      warnings.push({ type: "request-violation", message: c.message });
    }
  }

  return warnings;
}

export function checkDayStaffing({
  date,
  staff,
  assignmentMap,
  shiftTypeMap,
  holidaySet,
  staffingReqs,
  weekendStartDow,
}: {
  date: string;
  staff: Staff[];
  assignmentMap: AssignmentLookup;
  shiftTypeMap: Map<string, ShiftType>;
  holidaySet: Set<string>;
  /** Card #215: the weekend's first day from Settings (0 = Sunday … 6 = Saturday). */
  weekendStartDow: number;
  /** Card #208: the hidden staffing minimums no longer raise warnings — accepted and ignored. */
  staffingMins?: StaffingMinimum[];
  staffingReqs?: StaffingRequirement[];
}): Warning[] {
  const warnings: Warning[] = [];
  const dayType = getDayType(date, holidaySet, weekendStartDow);
  const dow = parseDate(date).getDay();

  function isOff(a: { shiftTypeId: string }): boolean {
    return shiftTypeMap.get(a.shiftTypeId)?.isOffShift ?? false;
  }

  if (staffingReqs && staffingReqs.length > 0) {
    const dayKey = holidaySet.has(date) ? "holiday" : String(dow);

    const shiftCounts = new Map<string, number>(); // by shiftTypeId
    for (const p of staff) {
      const a = assignmentMap.get(`${p.id}:${date}`);
      if (a && !isOff(a)) {
        shiftCounts.set(a.shiftTypeId, (shiftCounts.get(a.shiftTypeId) || 0) + 1);
      }
    }

    for (const req of staffingReqs) {
      if (req.dayKey !== dayKey) continue;
      if (req.minCount <= 0) continue;
      const actual = shiftCounts.get(req.shiftTypeId) || 0;
      if (actual < req.minCount) {
        const code = shiftTypeMap.get(req.shiftTypeId)?.code ?? "?";
        warnings.push({
          type: actual === 0 ? "shift-count" : "understaffed",
          message: `${actual}/${req.minCount} ${code} (${dayType})`,
        });
      }
    }
  }

  return warnings;
}

// Flag a staff member whose scheduled hours diverge from their pay-period target
// in EITHER direction. Strict: any non-noise difference fires (see PP_HOURS_EPSILON).
// Target from staffPpTarget (src/lib/fte.ts) — must match the grid's PP Totals row. No target
// (a type without an FTE % and no fixed hours) → no warning.
export function checkStaffPPHours({
  staff,
  pp,
  currentHours,
}: {
  staffId?: string; // accepted for call-site symmetry; not used
  staff: Staff;
  pp: PayPeriod | null;
  currentHours: number;
}): Warning | null {
  if (!pp) return null;
  const target = staffPpTarget(staff.ftePercentage, staff.fixedHoursPerPp ?? null, pp.targetHours);
  if (target == null || target <= 0) return null;
  const diff = currentHours - target;
  if (Math.abs(diff) <= PP_HOURS_EPSILON) return null;
  const over = diff > 0;
  const hrs = roundPPHours(currentHours);
  const tgt = roundPPHours(target);
  const d = roundPPHours(diff);
  return {
    type: over ? "over-hours" : "under-hours",
    message: `${staff.initials}: ${hrs}/${tgt}hrs this pay period (${over ? "+" : ""}${d})`,
  };
}
