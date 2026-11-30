import { describe, it, expect } from "vitest";
import { printRuleProps, aggregateColumnProps, printStaffProps } from "../schedule-props";
import { listMembersForMonth } from "../print-month-model";
import { RULE_ROWS, AGG_ROWS } from "./fixtures/schedule-props-rows";

// Card #611 slice 6a: the page's row → print-input mappings, extracted so the merge's server-side
// print model uses the very same ones. GOLDEN values were captured by running the page's inline
// mapping (src/app/page.tsx before the extraction) on these rows; the extracted functions must
// give them unchanged.

const GOLDEN_RULES = [{"enabled":true,"mode":"include","employmentTypeIds":["et1"],"minFtePercentage":0.5,"maxFtePercentage":null,"conditions":[{"quantifier":"has_any","categories":[],"shiftTypeIds":["or"],"exceptIds":[]}]},{"enabled":false,"mode":"exclude","employmentTypeIds":[],"minFtePercentage":null,"maxFtePercentage":0.4,"conditions":[]}];
const GOLDEN_AGGS = [{"id":"agg1","label":"OTHER","enabled":true,"isOther":true,"suppressMembers":true,"employmentTypeIds":[],"minFtePercentage":null,"maxFtePercentage":null,"conditions":[],"conditionScope":"day","criteria":null},{"id":"agg2","label":"RES","enabled":true,"isOther":false,"suppressMembers":false,"employmentTypeIds":["et2"],"minFtePercentage":null,"maxFtePercentage":0.8,"conditions":[{"quantifier":"has_any","categories":[],"shiftTypeIds":["call"],"exceptIds":[]}],"conditionScope":"month","criteria":null}];

describe("schedule-props (golden, from the page's mapping before the extraction)", () => {
  it("print column rules", () => {
    expect(JSON.parse(JSON.stringify(printRuleProps(RULE_ROWS)))).toEqual(GOLDEN_RULES);
  });
  it("list (aggregate) columns", () => {
    expect(JSON.parse(JSON.stringify(aggregateColumnProps(AGG_ROWS)))).toEqual(GOLDEN_AGGS);
  });
  it("print staff: the resolved FTE % (none for a fixed-hour type), inactive staff kept", () => {
    const fteType = { usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 0.9 };
    const fixedType = { usesFtePercentage: false, allowsFixedHours: true, defaultFtePercentage: null };
    expect(printStaffProps([
      { id: "a", initials: "AA", employmentTypeId: "et1", isActive: true, ftePercentage: null, employmentType: fteType },
      { id: "b", initials: "BB", employmentTypeId: "et2", isActive: false, ftePercentage: 0.5, employmentType: fixedType },
    ] as never)).toEqual([
      { id: "a", initials: "AA", employmentTypeId: "et1", ftePercentage: 0.9, isActive: true },
      { id: "b", initials: "BB", employmentTypeId: "et2", ftePercentage: null, isActive: false },
    ]);
  });
});

describe("listMembersForMonth (who a list column holds, by id, as print lists them)", () => {
  const staff = [
    { id: "a", initials: "AA", employmentTypeId: "et1", ftePercentage: 1, isActive: true },
    { id: "b", initials: "BB", employmentTypeId: "et2", ftePercentage: 0.5, isActive: true },
  ];
  const shiftTypes = [{ id: "or", code: "OR", isOffShift: false, isLeave: false }, { id: "call", code: "CALL", isOffShift: false, isLeave: false }, { id: "x", code: "X", isOffShift: true, isLeave: false }];
  const base = {
    staff, shiftTypes, printColumnRules: [], weekendStartDow: 6, zone: "UTC",
    printAggregateColumns: aggregateColumnProps([{ ...AGG_ROWS[0] }]) as never,
  };
  it("a catch-all column lists everyone working that day with no column of their own; never a day off", () => {
    const m = listMembersForMonth({
      ...base,
      // b has no column of their own: a rule prints only et1.
      printColumnRules: printRuleProps([{ enabled: true, mode: "include", employmentTypeIds: ["et1"], minFtePercentage: null, maxFtePercentage: null, conditions: [] }]) as never,
      assignments: [{ staffId: "b", date: "2026-12-07", shiftTypeId: "or", code: "OR" }, { staffId: "b", date: "2026-12-08", shiftTypeId: "x", code: "X" }],
    }, 2026, 11, new Date(2026, 10, 30));
    expect(m.get("agg1")?.get("2026-12-07")).toEqual(["b"]);
    expect(m.get("agg1")?.get("2026-12-08")).toEqual([]);
  });
  it("a month-scoped column judges the whole month, so a shift later in the month counts on an earlier day", () => {
    const res = aggregateColumnProps([{ ...AGG_ROWS[1], employmentTypeIds: [], maxFtePercentage: null }]);
    const m = listMembersForMonth({
      ...base, printAggregateColumns: res as never,
      assignments: [{ staffId: "b", date: "2026-12-03", shiftTypeId: "or", code: "OR" }, { staffId: "b", date: "2026-12-20", shiftTypeId: "call", code: "CALL" }],
    }, 2026, 11, new Date(2026, 10, 30));
    expect(m.get("agg2")?.get("2026-12-03")).toEqual(["b"]);
  });
  it("only the month's own days: the weekend spill day belongs to the next month", () => {
    // October 2026 ends on a Saturday (the weekend's first day), so print adds Sunday Nov 1.
    const m = listMembersForMonth({ ...base, assignments: [{ staffId: "b", date: "2026-11-01", shiftTypeId: "or", code: "OR" }] }, 2026, 9, new Date(2026, 8, 1));
    expect([...(m.get("agg1")?.keys() ?? [])].includes("2026-11-01")).toBe(false);
  });
});

// Card #611 slice 6b-1: the staff column order, extracted from src/app/page.tsx. GOLDEN values
// captured by running the page's inline orderStaff(effectiveFte …) code before the extraction.
import { orderedStaffRows, exportStaffProps } from "../schedule-props";
import { STAFF_ROWS } from "./fixtures/schedule-props-rows";
describe("staff column order (golden)", () => {
  it("default order, with a fixed-hour person (no FTE %) and an inactive person", () => {
    expect(exportStaffProps(STAFF_ROWS as never, null)).toEqual([
      {"id":"b","initials":"BB","employmentTypeId":"et2","ftePercentage":null,"isActive":false},
      {"id":"a","initials":"AA","employmentTypeId":"et1","ftePercentage":0.9,"isActive":true},
      {"id":"c","initials":"CC","employmentTypeId":"et1","ftePercentage":0.5,"isActive":true},
    ]);
  });
  it("manual order", () => {
    expect(orderedStaffRows(STAFF_ROWS as never, [{ key: "manual", dir: "asc" }]).map((p: { id: string }) => p.id)).toEqual(["a", "b", "c"]);
  });
  it("alphabetical, descending", () => {
    expect(orderedStaffRows(STAFF_ROWS as never, [{ key: "alphabetical", dir: "desc" }]).map((p: { id: string }) => p.id)).toEqual(["c", "b", "a"]);
  });
});
