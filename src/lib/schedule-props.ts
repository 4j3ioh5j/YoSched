/**
 * Card #611 slice 6a: the database rows → print-input mappings the schedule page and the merge's
 * server-side print model both use, so the two can never drift. Pure.
 */
import { coerceConditions } from "./print-column-visibility";
import { liveCriteria } from "./print-criteria";
import { effectiveFte } from "./fte";
import { orderStaff, parseStaffOrderCriteria, type OrderableStaff } from "./staff-order";

type RuleRow = { enabled: boolean; mode: string; employmentTypeIds: string[]; minFtePercentage: number | null; maxFtePercentage: number | null; conditions: unknown };
type AggRow = Omit<RuleRow, "mode"> & {
  id: string; label: string; isOther: boolean; suppressMembers: boolean; conditionScope: string; criteria: unknown; criteriaBase: unknown;
};

/** Settings › Print column rules, as the grid and print read them. */
export function printRuleProps(rows: readonly RuleRow[]) {
  return rows.map((r) => ({
    enabled: r.enabled,
    mode: r.mode,
    employmentTypeIds: r.employmentTypeIds,
    minFtePercentage: r.minFtePercentage,
    maxFtePercentage: r.maxFtePercentage,
    conditions: coerceConditions(r.conditions),
  }));
}

/** Settings › Additional (list) columns, as the grid and print read them. */
export function aggregateColumnProps(rows: readonly AggRow[]) {
  return rows.map((c) => ({
    id: c.id,
    label: c.label,
    enabled: c.enabled,
    isOther: c.isOther,
    suppressMembers: c.suppressMembers,
    employmentTypeIds: c.employmentTypeIds,
    minFtePercentage: c.minFtePercentage,
    maxFtePercentage: c.maxFtePercentage,
    conditions: coerceConditions(c.conditions),
    conditionScope: c.conditionScope,
    criteria: liveCriteria(c as Parameters<typeof liveCriteria>[0]), // card #309: null = the single rule above
  }));
}

/** The staff fields print reads; the FTE % is the resolved one (null for a type without one). */
export function printStaffProps(rows: readonly (Parameters<typeof effectiveFte>[0] & { id: string; initials: string; employmentTypeId: string; isActive: boolean; employmentType: Parameters<typeof effectiveFte>[1] })[]) {
  return rows.map((p) => ({ id: p.id, initials: p.initials, employmentTypeId: p.employmentTypeId, ftePercentage: effectiveFte(p, p.employmentType), isActive: p.isActive }));
}

/** The schedule's staff column order (Settings › Staff column ordering), over the resolved FTE %;
 *  the page's grid and print, and the merge's export, all order staff with this. */
export function orderedStaffRows<S extends Parameters<typeof effectiveFte>[0] & { employmentType: Parameters<typeof effectiveFte>[1] } & Omit<OrderableStaff, "ftePercentage">>(
  rows: readonly S[],
  staffColumnOrder: unknown,
): (S & { ftePercentage: number | null })[] {
  return orderStaff(rows.map((p) => ({ ...p, ftePercentage: effectiveFte(p, p.employmentType) })), parseStaffOrderCriteria(staffColumnOrder));
}

/** The staff print reads, in the schedule's column order (ExportScheduleInput.staff). */
export function exportStaffProps(rows: Parameters<typeof orderedStaffRows>[0] & readonly { isActive: boolean; employmentTypeId: string }[], staffColumnOrder: unknown) {
  return orderedStaffRows(rows, staffColumnOrder).map((p) => ({
    id: p.id, initials: p.initials, employmentTypeId: (p as unknown as { employmentTypeId: string }).employmentTypeId,
    ftePercentage: p.ftePercentage, isActive: (p as unknown as { isActive: boolean }).isActive,
  }));
}
