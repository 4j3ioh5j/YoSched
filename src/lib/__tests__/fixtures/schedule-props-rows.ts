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
