import {
  ppWeekForDate,
  ppIndexForDate,
  matchesWhen,
  ruleToWhen,
  type PayPeriodRange,
} from "./recurrence";

export type AvailabilityRule = {
  type: "available" | "unavailable";
  strength: "rule" | "preference";
  conditionStaffId?: string | null;
  conditionType?: "working" | "not_working" | null;
  // Normalized WHEN columns — the sole recurrence representation (slice 7 dropped
  // the legacy dayOfWeek/pattern/cycle* columns). ruleToWhen reads these.
  whenKind?: string | null;
  whenDays?: number[] | null;
  whenPpWeek?: number | null;
  whenOrds?: number[] | null;
  whenCycleUnit?: string | null;
  whenCycleN?: number | null;
  whenCycleOffset?: number | null;
};

// The pay-period helpers + PayPeriodRange moved to recurrence.ts (to break a
// circular import); re-export them so existing importers from here keep working.
export { ppWeekForDate, ppIndexForDate, type PayPeriodRange };

export function matchesPattern(
  rule: { pattern: string; cycleLength?: number | null; cycleOffset?: number | null },
  dateStr: string,
  payPeriods: PayPeriodRange[]
): boolean {
  switch (rule.pattern) {
    case "every":
      return true;
    case "pp_week_1": {
      const week = ppWeekForDate(dateStr, payPeriods);
      return week === 1;
    }
    case "pp_week_2": {
      const week = ppWeekForDate(dateStr, payPeriods);
      return week === 2;
    }
    case "every_n": {
      const n = rule.cycleLength ?? 2;
      const offset = rule.cycleOffset ?? 0;
      const ppIdx = ppIndexForDate(dateStr, payPeriods);
      if (ppIdx < 0) return true;
      const week = ppWeekForDate(dateStr, payPeriods);
      const occurrence = ppIdx * 2 + (week === 2 ? 1 : 0);
      return occurrence % n === offset;
    }
    default:
      return true;
  }
}

export function evaluateAvailability(
  rules: AvailabilityRule[],
  dateStr: string,
  payPeriods: PayPeriodRange[],
  isStaffAssigned?: (staffId: string, date: string) => boolean
): { available: boolean; weight: number } {
  let hardAvailable = false;
  let hardUnavailable = false;
  let weight = 0;

  // matchesWhen applies the weekday gate, so iterate all rules (no dayOfWeek
  // pre-filter). A rule that doesn't apply to this date simply doesn't match.
  // With no matching rules, weight stays 0 → unavailable, exactly as the old
  // "no rules for this day-of-week → {available:false, weight:0}" early return.
  for (const rule of rules) {
    if (!matchesWhen(ruleToWhen(rule), dateStr, payPeriods)) continue;

    if (rule.conditionStaffId && rule.conditionType && isStaffAssigned) {
      const assigned = isStaffAssigned(rule.conditionStaffId, dateStr);
      if (rule.conditionType === "working" && !assigned) continue;
      if (rule.conditionType === "not_working" && assigned) continue;
    }

    if (rule.type === "available") {
      if (rule.strength === "rule") hardAvailable = true;
      else weight += 1;
    } else {
      if (rule.strength === "rule") hardUnavailable = true;
      else weight -= 1;
    }
  }

  if (hardUnavailable) return { available: false, weight: -10 };
  if (hardAvailable) return { available: true, weight: weight + 10 };
  return { available: weight > 0, weight };
}

/**
 * Card #1261: may the person work this shift that day? `asked`: a request asks for this very shift and the
 * department lets a request use a day outside the person's usual weekdays. Then the plain "every week" rules
 * are left out, and the rest decides as always: a rule for certain weeks, or one that depends on another
 * person, still closes the day, also when it is the person's only rule that opens that weekday.
 */
export function availableForShift(
  rules: AvailabilityRule[],
  dateStr: string,
  payPeriods: PayPeriodRange[],
  isStaffAssigned: ((staffId: string, date: string) => boolean) | undefined,
  asked: boolean,
): boolean {
  if (evaluateAvailability(rules, dateStr, payPeriods, isStaffAssigned).available) return true;
  if (!asked) return false;
  const dow = new Date(dateStr + "T12:00:00").getDay();
  const others = rules.filter((r) => r.conditionStaffId || ruleToWhen(r).kind !== "every");
  const opensThisWeekday = others.some((r) => {
    const days = ruleToWhen(r).daysOfWeek;
    return r.type === "available" && (days.length === 0 || days.includes(dow));
  });
  const kept: AvailabilityRule[] = opensThisWeekday ? others : [...others, { type: "available", strength: "rule", whenKind: "every", whenDays: [] }];
  return evaluateAvailability(kept, dateStr, payPeriods, isStaffAssigned).available;
}

export function isBaseWorkDay(
  rules: AvailabilityRule[],
  dayOfWeek: number
): boolean {
  // A base work day is the trivial hard/available/unconditioned "every
  // occurrence" rule covering this weekday. Read through the WHEN model
  // (ruleToWhen prefers the explicit when* columns, else bridges legacy) so a
  // picker-authored rule whose inert legacy pattern is "every" is still judged
  // by its real recurrence; a multi-day every rule counts for each covered day.
  return rules.some((r) => {
    if (r.type !== "available" || r.strength !== "rule" || r.conditionStaffId) return false;
    const w = ruleToWhen(r);
    return w.kind === "every" && (w.daysOfWeek.length === 0 || w.daysOfWeek.includes(dayOfWeek));
  });
}

export function getBaseWorkDays(rules: AvailabilityRule[]): number[] {
  const days: number[] = [];
  for (let d = 0; d <= 6; d++) {
    if (isBaseWorkDay(rules, d)) days.push(d);
  }
  return days;
}

// Removed in slice 7: hasAdvancedRules / getRuleSummary were legacy-pattern
// readers with no production callers — describeWhen (recurrence.ts) supersedes
// the summary, and rule classification routes through the WHEN model
// (isPlainWeekdayWhen / isPlainRule in the staff editor).
