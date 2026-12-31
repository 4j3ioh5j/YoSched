// Card #1327: what a person actually worked, by shift, to compare "Allocated time" with. Server only (scheduler hours).
import { getShiftHours, resolveShiftHourOverride, type ScheduleShiftType, type StaffOverride, type DayType } from "./auto-scheduler";
import { isWeekendDate } from "./scheduler-tuning";

export type WorkedShift = Pick<ScheduleShiftType, "id" | "defaultHours" | "defaultHoursWeekend" | "defaultHoursHoliday"> & { category: string; isLeave: boolean; isOffShift: boolean };
export type WorkedShare = { days: number; byShift: { shiftTypeId: string; days: number }[] };

/** Days with hours, per work shift. A day off, a leave day and a day worth no hours are not worked days. */
export function workedShare(o: {
  staffId: string; assignments: readonly { date: string; shiftTypeId: string }[]; shifts: readonly WorkedShift[];
  overrides: readonly StaffOverride[]; holidays: ReadonlySet<string>; weekendStartDow: number;
}): WorkedShare {
  const shifts = new Map(o.shifts.map((s) => [s.id, s]));
  const hours = new Map(o.overrides.map((x) => [`${x.staffId}:${x.shiftTypeId}`, resolveShiftHourOverride(x)]));
  const count = new Map<string, number>();
  let days = 0;
  for (const a of o.assignments) {
    const st = shifts.get(a.shiftTypeId);
    if (!st || st.category !== "work" || st.isLeave || st.isOffShift) continue;
    const day: DayType = o.holidays.has(a.date) ? "holiday" : isWeekendDate(a.date, o.weekendStartDow) ? "weekend" : "weekday";
    if (!(getShiftHours(o.staffId, st as ScheduleShiftType, hours, day) > 0)) continue;
    days++;
    count.set(st.id, (count.get(st.id) ?? 0) + 1);
  }
  return { days, byShift: [...count].map(([shiftTypeId, n]) => ({ shiftTypeId, days: n })).sort((a, b) => b.days - a.days) };
}
