import { describe, it, expect } from "vitest";
import { loadExportInput } from "../export-input-db";
import { STAFF_ROWS, RULE_ROWS, AGG_ROWS } from "./fixtures/schedule-props-rows";
import { exportStaffProps, printRuleProps, aggregateColumnProps } from "../schedule-props";

// Card #611 slice 6b-1: the server-side print input reads everything through the caller's
// transaction and maps it exactly as the page does (the shared schedule-props functions).

const D = (s: string) => new Date(`${s}T00:00:00Z`);
function tx(seen: string[]) {
  const t = (name: string, rows: unknown) => ({ findMany: async (a: unknown) => { seen.push(`${name}:${JSON.stringify(a)}`); return rows; }, findFirst: async () => { seen.push(name); return rows; } });
  return {
    schedulingPreferences: t("prefs", { staffColumnOrder: [{ key: "manual" }], timeZone: "America/Chicago", dateFormat: "YYYY-MM-DD", specialColumnOrder: ["agg:agg1"] }),
    staff: t("staff", STAFF_ROWS),
    shiftType: t("shiftType", [{ id: "or", code: "OR", isOffShift: false, isLeave: false, dedicatedColumn: false, boldOnSchedule: true, printBackgroundColor: null }]),
    assignment: t("assignment", [{ staffId: "a", date: D("2026-12-07"), shiftTypeId: "or" }]),
    payPeriod: t("payPeriod", [{ startDate: D("2026-12-06"), endDate: D("2026-12-19"), targetHours: 80 }]),
    holiday: t("holiday", [{ date: D("2026-12-25") }]),
    countColumn: t("countColumn", [{ id: "c1", label: "#", shiftTypeIds: ["or"] }]),
    printColumnRule: t("printColumnRule", RULE_ROWS),
    printAggregateColumn: t("printAggregateColumn", AGG_ROWS),
    scheduleVersion: t("scheduleVersion", [{ year: 2026, month: 11, versionNumber: 3 }]),
  };
}

describe("loadExportInput", () => {
  it("maps every field as the page does, through the shared mappings", async () => {
    const seen: string[] = [];
    const input = await loadExportInput(tx(seen) as never, { start: "2026-12-01", end: "2027-01-01" });
    expect(input.staff).toEqual(exportStaffProps(STAFF_ROWS as never, [{ key: "manual" }]));
    expect(input.assignments).toEqual([{ staffId: "a", date: "2026-12-07", shiftTypeId: "or", code: "OR" }]);
    expect(input.payPeriods).toEqual([{ startDate: "2026-12-06", endDate: "2026-12-19" }]);
    expect(input.holidays).toEqual([{ date: "2026-12-25" }]);
    expect(input.printColumnRules).toEqual(printRuleProps(RULE_ROWS));
    expect(input.printAggregateColumns).toEqual(aggregateColumnProps(AGG_ROWS));
    expect(input).toMatchObject({ zone: "America/Chicago", dateFormat: "YYYY-MM-DD", specialColumnOrder: ["agg:agg1"], versions: [{ year: 2026, month: 11, versionNumber: 3 }] });
    expect(input.shiftTypes[0]).toMatchObject({ boldOnSchedule: true, printBackgroundColor: null });
  });
  it("reads only the span's cells, and the stored pay periods (never regenerates them)", async () => {
    const seen: string[] = [];
    await loadExportInput(tx(seen) as never, { start: "2026-12-01", end: "2027-01-01" });
    expect(seen.find((s) => s.startsWith("assignment:"))).toContain('"gte":"2026-12-01T00:00:00.000Z","lte":"2027-01-01T00:00:00.000Z"');
    expect(seen.some((s) => s.startsWith("payPeriod:"))).toBe(true);
  });
});
