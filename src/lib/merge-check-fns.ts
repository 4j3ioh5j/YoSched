/**
 * Card #611 slice 5: the grid's own checks, bound on the SERVER to one snapshot of YoSched (the
 * auto-schedule input read in the caller's transaction), for merge-soft-checks.ts.
 */
import type { AutoScheduleInput } from "./auto-scheduler";
import { countedHoursFn } from "./auto-scheduler";
import { checkCellWarnings, checkDayStaffing, checkStaffPPHours } from "./constraints";
import { buildFollowRuleMap } from "./follow-rules";
import { readTuning } from "./scheduler-tuning";
import type { SoftCheckInput, GridMap } from "./merge-soft-checks";

const days = (start: string, end: string) => {
  const out: string[] = [];
  for (let t = Date.parse(`${start}T12:00:00Z`); t <= Date.parse(`${end}T12:00:00Z`); t += 86_400_000) out.push(new Date(t).toISOString().slice(0, 10));
  return out;
};

export function serverCheckFns(auto: AutoScheduleInput): Pick<SoftCheckInput, "cellCheck" | "dayCheck" | "hoursCheck" | "periodOf"> {
  type CStaff = Parameters<typeof checkCellWarnings>[0]["staff"];
  type CShift = Parameters<typeof checkCellWarnings>[0]["shiftTypeMap"] extends Map<string, infer S> ? S : never;
  // The auto-schedule input writes "no FTE %" as 0 (build-auto-schedule-input.ts). The grid's
  // checks expect null there, so a fixed-hour person is held to their fixed hours, not to zero.
  const staff = auto.staff.map((p) => ({ ...p, ftePercentage: p.ftePercentage === 0 ? null : p.ftePercentage })) as unknown as CStaff[];
  const staffById = new Map(staff.map((s) => [s.id, s] as const));
  const shiftTypeMap = new Map(auto.shiftTypes.map((s) => [s.id, s as unknown as CShift] as const));
  const holidaySet = new Set(auto.holidays.map((h) => h.date));
  const followRuleMap = buildFollowRuleMap(auto.followRules ?? []);
  const approved = (auto.scheduleRequests ?? []).filter((r) => r.status === "approved");
  const weekendStartDow = readTuning(auto.schedulingPreferences).weekendStartDow;
  const hoursOf = countedHoursFn(auto);
  const periods = auto.payPeriods.map((p, i) => ({ id: `${p.startDate}`, i, ...p }));
  const periodById = new Map(periods.map((p) => [p.id, p] as const));

  return {
    cellCheck: (staffId, date, map: GridMap) => {
      const p = staffById.get(staffId);
      const cell = map.get(`${staffId}:${date}`);
      if (!p || !cell) return [];
      return checkCellWarnings({
        staffId, date, shiftTypeId: cell.shiftTypeId, staff: p, shiftTypeMap, assignmentMap: map, allStaff: staff, holidaySet, followRuleMap,
        scheduleRequests: [...approved, ...(auto.edgeRequests ?? []).filter((r) => r.status === "approved")].filter((r) => r.staffId === staffId),
        requiredFollowers: auto.requiredFollowers ?? [], // card #1303
      }).map((w) => w.message);
    },
    dayCheck: (date, map: GridMap) =>
      checkDayStaffing({ date, staff, assignmentMap: map, shiftTypeMap, holidaySet, weekendStartDow, staffingReqs: auto.staffingRequirements as never }).map((w) => w.message),
    hoursCheck: (staffId, periodId, map: GridMap) => {
      const p = staffById.get(staffId);
      const pp = periodById.get(periodId);
      if (!p || !pp) return null;
      let hours = 0;
      for (const d of days(pp.startDate, pp.endDate)) {
        const c = map.get(`${staffId}:${d}`);
        if (c) hours += hoursOf(staffId, c.shiftTypeId, d);
      }
      return checkStaffPPHours({ staff: p, pp: { startDate: pp.startDate, endDate: pp.endDate, targetHours: pp.targetHours }, currentHours: hours })?.message ?? null;
    },
    periodOf: (date) => periods.find((p) => p.startDate <= date && date <= p.endDate)?.id ?? null,
  };
}
