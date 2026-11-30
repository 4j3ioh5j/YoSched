/**
 * Card #611 slice 6b-1: the printed schedule's input (ExportScheduleInput, as Print and Export year
 * build it in the browser), read on the SERVER through the caller's transaction, for the merge's
 * merged file. Every row is mapped the way src/app/page.tsx maps it, through the same shared
 * functions (src/lib/schedule-props.ts and the page's own helpers). Read only: the pay periods are
 * read as stored (getPayPeriods may regenerate rows, so it is never called here).
 */
import type { Prisma } from "@/generated/prisma/client";
import type { ExportScheduleInput } from "./print-month-model";
import { aggregateColumnProps, exportStaffProps, printRuleProps } from "./schedule-props";
import { parseSpecialColumnOrder } from "./special-columns";
import { dayShadingFrom } from "./day-shading";
import { printLayoutFrom } from "./print-layout";
import { readTuning } from "./scheduler-tuning";
import { resolveZone } from "./time-zone";
import type { DateFormatKey } from "./date-format";

const day = (d: Date) => d.toISOString().slice(0, 10);
const asDate = (s: string) => new Date(`${s}T00:00:00Z`);

/** `span`: the dates whose cells print (whole months plus their spill days). */
export async function loadExportInput(tx: Prisma.TransactionClient, span: { start: string; end: string }): Promise<ExportScheduleInput> {
  const [prefs, staff, shiftTypes, assignments, payPeriods, holidays, countColumns, printRules, printAggs, versions] = await Promise.all([
    tx.schedulingPreferences.findFirst(),
    // As the page: the active roster plus anyone with assignments (historical columns).
    tx.staff.findMany({ where: { OR: [{ isActive: true }, { assignments: { some: {} } }] }, orderBy: { sortOrder: "asc" }, include: { employmentType: true } }),
    tx.shiftType.findMany({ orderBy: { sortOrder: "asc" } }),
    tx.assignment.findMany({ where: { date: { gte: asDate(span.start), lte: asDate(span.end) } }, select: { staffId: true, date: true, shiftTypeId: true } }),
    tx.payPeriod.findMany({ orderBy: { startDate: "asc" } }),
    tx.holiday.findMany({ orderBy: { date: "asc" } }),
    tx.countColumn.findMany({ orderBy: { sortOrder: "asc" } }),
    tx.printColumnRule.findMany({ orderBy: { sortOrder: "asc" } }),
    tx.printAggregateColumn.findMany({ orderBy: { sortOrder: "asc" } }),
    tx.scheduleVersion.findMany({ where: { isCurrent: true }, select: { year: true, month: true, versionNumber: true } }),
  ]);
  const code = new Map(shiftTypes.map((s) => [s.id, s.code] as const));
  return {
    staff: exportStaffProps(staff as never, prefs?.staffColumnOrder),
    assignments: assignments.map((a) => ({ staffId: a.staffId, date: day(a.date), shiftTypeId: a.shiftTypeId, code: code.get(a.shiftTypeId) ?? "" })),
    shiftTypes: shiftTypes.map((st) => ({
      id: st.id, code: st.code, isOffShift: st.isOffShift, isLeave: st.isLeave, dedicatedColumn: st.dedicatedColumn,
      boldOnSchedule: st.boldOnSchedule, printBackgroundColor: st.printBackgroundColor ?? null,
    })),
    payPeriods: payPeriods.map((pp) => ({ startDate: day(pp.startDate), endDate: day(pp.endDate) })),
    holidays: holidays.map((h) => ({ date: day(h.date) })),
    countColumns: countColumns.map((c) => ({ id: c.id, label: c.label, shiftTypeIds: c.shiftTypeIds })),
    specialColumnOrder: parseSpecialColumnOrder(prefs?.specialColumnOrder),
    printColumnRules: printRuleProps(printRules) as ExportScheduleInput["printColumnRules"],
    printAggregateColumns: aggregateColumnProps(printAggs) as ExportScheduleInput["printAggregateColumns"],
    dayShading: dayShadingFrom(prefs),
    printLayout: printLayoutFrom(prefs),
    zone: resolveZone(prefs?.timeZone ?? null),
    weekendStartDow: readTuning(prefs).weekendStartDow,
    dateFormat: (prefs?.dateFormat ?? "MMMM D, YYYY") as DateFormatKey,
    versions,
  };
}
