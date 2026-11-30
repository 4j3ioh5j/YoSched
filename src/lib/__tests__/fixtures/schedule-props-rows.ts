// Card #611 slice 6a: database rows for the schedule-props golden test (print rules and list columns).
export const RULE_ROWS = [
  { enabled: true, mode: "include", employmentTypeIds: ["et1"], minFtePercentage: 0.5, maxFtePercentage: null, conditions: [{ kind: "worksShift", shiftTypeIds: ["or"], scope: "month" }] },
  { enabled: false, mode: "exclude", employmentTypeIds: [], minFtePercentage: null, maxFtePercentage: 0.4, conditions: "not a list" },
];
export const AGG_ROWS = [
  {
    id: "agg1", label: "OTHER", enabled: true, isOther: true, suppressMembers: true, employmentTypeIds: [], minFtePercentage: null, maxFtePercentage: null,
    conditions: [], conditionScope: "day", criteria: null, criteriaBase: null,
  },
  {
    id: "agg2", label: "RES", enabled: true, isOther: false, suppressMembers: false, employmentTypeIds: ["et2"], minFtePercentage: null, maxFtePercentage: 0.8,
    conditions: [{ kind: "worksShift", shiftTypeIds: ["call"], scope: "month" }], conditionScope: "month",
    criteria: [{ mode: "include", employmentTypeIds: ["et2"], minFtePercentage: null, maxFtePercentage: 0.8, conditions: [] }],
    criteriaBase: { employmentTypeIds: ["et2"], minFtePercentage: null, maxFtePercentage: 0.8, conditions: [{ kind: "worksShift", shiftTypeIds: ["call"], scope: "month" }], conditionScope: "month" },
  },
];

// Card #611 slice 6b-1: staff rows (as the page loads them) for the export's staff order golden.
const fteType = { id: "et1", name: "Staff", sortOrder: 1, usesFtePercentage: true, allowsFixedHours: false, defaultFtePercentage: 0.9 };
const fixedType = { id: "et2", name: "Locum", sortOrder: 0, usesFtePercentage: false, allowsFixedHours: true, defaultFtePercentage: null };
export const STAFF_ROWS = [
  { id: "c", initials: "CC", name: "Cy", sortOrder: 2, createdAt: new Date(3), isActive: true, isAutoScheduled: true, employmentTypeId: "et1", ftePercentage: 0.5, fixedHoursPerPp: null, employmentType: fteType },
  { id: "a", initials: "AA", name: "Ann", sortOrder: 0, createdAt: new Date(1), isActive: true, isAutoScheduled: true, employmentTypeId: "et1", ftePercentage: null, fixedHoursPerPp: null, employmentType: fteType },
  { id: "b", initials: "BB", name: "Bo", sortOrder: 1, createdAt: new Date(2), isActive: false, isAutoScheduled: false, employmentTypeId: "et2", ftePercentage: 0.4, fixedHoursPerPp: 60, employmentType: fixedType },
];
