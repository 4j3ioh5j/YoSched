import { describe, it, expect } from "vitest";
import { assembleEquityModel, computeStatsModel, type AssembleShiftType, type RawStatsData } from "../model";
import { shapeBarSeries } from "../series";
import type { FairnessSummary, FairnessMetrics, FairnessDeviation } from "../../fairness";

const metric = (
  staffId: string,
  initials: string,
  ftePercentage: number,
  extra: Partial<FairnessMetrics> = {},
): FairnessMetrics => ({
  staffId,
  initials,
  ftePercentage,
  desirabilityScore: 0,
  undesirableShiftCount: 0,
  desirableShiftCount: 0,
  holidayWorkCount: 0,
  totalWorkDays: 0,
  totalLeaveDays: 0,
  shiftCounts: {},
  ...extra,
});

const dev = (o: Partial<FairnessDeviation> = {}): FairnessDeviation => ({
  desirability: 0,
  holidayWork: 0,
  overall: 0,
  perShift: {},
  ...o,
});

function fairness(
  metrics: FairnessMetrics[],
  opts: {
    deviations?: Record<string, FairnessDeviation>;
    displayDeviations?: Record<string, FairnessDeviation>;
    averages?: FairnessSummary["averages"];
  } = {},
): FairnessSummary {
  return {
    metrics,
    averages: opts.averages ?? { desirabilityScore: 1.5, holidayWorkCount: 2, perShift: { CALL: 3 } },
    trackedShiftCodes: ["CALL"],
    equityShiftCodes: ["CALL"],
    deviations: new Map(metrics.map((m) => [m.staffId, opts.deviations?.[m.staffId] ?? dev()])),
    displayDeviations: new Map(metrics.map((m) => [m.staffId, opts.displayDeviations?.[m.staffId] ?? dev()])),
  };
}

// work = weekday-only (0 weekend/holiday hours); call = full hours every day type; off = not FTE.
const SHIFT_TYPES: AssembleShiftType[] = [
  { id: "work", countsTowardFte: true, defaultHours: 10, defaultHoursWeekend: 0, defaultHoursHoliday: 0 },
  { id: "call", countsTowardFte: true, defaultHours: 24, defaultHoursWeekend: 24, defaultHoursHoliday: 24 },
  { id: "off", countsTowardFte: false, defaultHours: 0, defaultHoursWeekend: 0, defaultHoursHoliday: 0 },
];

describe("assembleEquityModel — hours / weekend / override parity", () => {
  // 2026-06-03 Wed (weekday), 2026-06-06 Sat (weekend).
  const model = assembleEquityModel({
    fairness: fairness([
      metric("p1", "AA", 1.0, { totalWorkDays: 3, totalLeaveDays: 1 }),
      metric("p2", "BB", 0.5, { totalWorkDays: 1, totalLeaveDays: 0 }),
    ]),
    staff: [
      { id: "p1", name: "Alice", isAutoScheduled: true, ftePercentage: 1.0, employmentTypeId: "et-fte", employmentTypeName: "FTE" },
      { id: "p2", name: "Bob", isAutoScheduled: false, ftePercentage: 0.5, employmentTypeId: "et-fee", employmentTypeName: "Fee Basis" },
    ],
    assignments: [
      { staffId: "p1", shiftTypeId: "work", date: "2026-06-03", code: "WORK", isOffShift: false },
      { staffId: "p1", shiftTypeId: "work", date: "2026-06-06", code: "WORK", isOffShift: false },
      { staffId: "p1", shiftTypeId: "call", date: "2026-06-06", code: "CALL", isOffShift: false },
      { staffId: "p2", shiftTypeId: "call", date: "2026-06-03", code: "CALL", isOffShift: false },
    ],
    shiftTypes: SHIFT_TYPES,
    overrides: [{ staffId: "p1", shiftTypeId: "call", durationHrs: 30 }],
    holidays: [],
    weekendStartDow: 6,
  });

  const p1 = () => model.data.find((d) => d.staffId === "p1")!;
  const p2 = () => model.data.find((d) => d.staffId === "p2")!;

  it("skips weekend hours for weekday-only shifts, keeps weekend-eligible ones, and applies overrides", () => {
    // p1: WORK Wed +10; WORK Sat skipped; CALL Sat override 30 => 40
    expect(p1().totalHours).toBe(40);
    // p2: CALL Wed default 24
    expect(p2().totalHours).toBe(24);
  });

  it("tallies every non-off shift regardless of weekend", () => {
    expect(p1().shiftTally).toEqual({ WORK: 2, CALL: 1 });
    expect(p2().shiftTally).toEqual({ CALL: 1 });
  });

  it("derives the date range from assignment dates", () => {
    expect(model.dateRange).toEqual({ min: "2026-06-03", max: "2026-06-06" });
  });

  it("lists shift codes sorted and unique", () => {
    expect(model.shiftCodes).toEqual(["CALL", "WORK"]);
  });

  it("FTE-normalizes department averages and passes fairness averages through", () => {
    // totalHours: (40/1 + 24/0.5) / 2 = 44
    expect(model.averages.totalHours).toBe(44);
    // workDays: (3/1 + 1/0.5) / 2 = 2.5 ; leaveDays: (1/1 + 0) / 2 = 0.5
    expect(model.averages.totalWorkDays).toBe(2.5);
    expect(model.averages.totalLeaveDays).toBe(0.5);
    expect(model.averages.desirabilityScore).toBe(1.5);
    expect(model.averages.holidayWorkCount).toBe(2);
    expect(model.averages.perShift).toEqual({ CALL: 3 });
  });
});

describe("assembleEquityModel — staff mapping", () => {
  it("maps name/employment/fte and wires both deviation maps through", () => {
    const model = assembleEquityModel({
      fairness: fairness(
        [metric("p1", "AA", 1.0)],
        {
          deviations: { p1: dev({ desirability: 0.7, holidayWork: -0.2, overall: 0.5, perShift: { CALL: 0.3 } }) },
          displayDeviations: { p1: dev({ desirability: 0.1, holidayWork: 0.2, overall: 0.9, perShift: { CALL: -0.4 } }) },
        },
      ),
      staff: [{ id: "p1", name: "Alice", isAutoScheduled: true, ftePercentage: null, employmentTypeId: "et-fte", employmentTypeName: "FTE" }],
      assignments: [],
      shiftTypes: SHIFT_TYPES,
      overrides: [],
      holidays: [],
      weekendStartDow: 6,
    });
    const row = model.data[0];
    expect(row.name).toBe("Alice");
    expect(row.employmentTypeName).toBe("FTE");
    expect(row.ftePercentage).toBe(1.0); // null defaults to 1.0
    expect(row.deviation).toEqual({ desirability: 0.7, holidayWork: -0.2, overall: 0.5, perShift: { CALL: 0.3 } });
    expect(row.displayDeviation).toEqual({ desirability: 0.1, holidayWork: 0.2, overall: 0.9, perShift: { CALL: -0.4 } });
  });
});

describe("computeStatsModel — full engine wiring", () => {
  it("runs computeFairness + assembleEquityModel from the raw payload", () => {
    const raw: RawStatsData = {
      staff: [
        { id: "p1", initials: "AA", name: "Alice", ftePercentage: 1.0, isActive: true, isAutoScheduled: true, inFairness: true, employmentTypeId: "et-fte", employmentTypeName: "FTE", eligibleShiftTypeIds: [], allocated: 0 },
      ],
      assignments: [
        {
          staffId: "p1",
          shiftTypeId: "call",
          date: "2026-06-03",
          shiftType: { id: "call", code: "CALL", defaultHours: 24, countsTowardFte: true, countsAsHolidayWork: true, isLeave: false, isOffShift: false },
        },
      ],
      shiftTypes: [{ id: "call", countsTowardFte: true, defaultHours: 24, defaultHoursWeekend: 24, defaultHoursHoliday: 24 }],
      desirabilityWeights: [],
      holidays: [],
      weekendStartDow: 6,
      equityFactors: [],
      overrides: [],
    };
    const model = computeStatsModel(raw);
    expect(model.data).toHaveLength(1);
    expect(model.data[0].staffId).toBe("p1");
    expect(model.data[0].totalHours).toBe(24);
    expect(model.data[0].shiftTally).toEqual({ CALL: 1 });
    expect(model.dateRange).toEqual({ min: "2026-06-03", max: "2026-06-03" });
    expect(model.shiftCodes).toEqual(["CALL"]);
  });

  it("excludes inactive / non-auto-scheduled staff (computeFairness gate)", () => {
    const raw: RawStatsData = {
      staff: [
        { id: "p1", initials: "AA", name: "Alice", ftePercentage: 1.0, isActive: false, isAutoScheduled: true, inFairness: true, employmentTypeId: "et-fte", employmentTypeName: "FTE", eligibleShiftTypeIds: [], allocated: 0 },
      ],
      assignments: [],
      shiftTypes: [],
      desirabilityWeights: [],
      holidays: [],
      weekendStartDow: 6,
      equityFactors: [],
      overrides: [],
    };
    expect(computeStatsModel(raw).data).toHaveLength(0);
  });
});

describe("card #1327: counts per unallocated FTE", () => {
  const call = { id: "call", code: "CALL", defaultHours: 10, countsTowardFte: true, countsAsHolidayWork: true, isLeave: false, isOffShift: false };
  const person = (id: string, ftePercentage: number | null, allocated: number) => ({
    id, initials: id, name: id, ftePercentage, isActive: true, isAutoScheduled: true, inFairness: true,
    employmentTypeId: "et", employmentTypeName: "T", eligibleShiftTypeIds: ["call"], allocated,
  });
  const shifts = (id: string, n: number) => Array.from({ length: n }, (_, i) => ({ staffId: id, shiftTypeId: "call", date: `2026-06-0${i + 1}`, shiftType: call }));
  const raw: RawStatsData = {
    // AA 1.0, BB half allocated, CC 0.8 with a quarter allocated, DD all of it, EE has no FTE %.
    staff: [person("AA", 1, 0), person("BB", 1, 0.5), person("CC", 0.8, 0.25), person("DD", 1, 1), person("EE", null, 0)],
    assignments: [...shifts("AA", 4), ...shifts("BB", 2), ...shifts("CC", 3), ...shifts("DD", 5), ...shifts("EE", 1)],
    shiftTypes: [{ id: "call", countsTowardFte: true, defaultHours: 10, defaultHoursWeekend: 10, defaultHoursHoliday: 10 }],
    desirabilityWeights: [{ shiftTypeId: "call", dayOfWeek: 1, weight: -1 }],
    holidays: [], weekendStartDow: 6, overrides: [],
    equityFactors: [{ factorType: "shift", shiftTypeId: "call", shiftCode: "CALL", weight: 1, enabled: true }],
  };
  const bars = (m: ReturnType<typeof computeStatsModel>) =>
    Object.fromEntries(shapeBarSeries(m.data, ["CALL"], false, true).map((r) => [r.initials, Math.round((r.CALL as number) * 1000) / 1000]));

  it("charts, averages and z-scores all divide by it; a person with none is left out and named", () => {
    const m = computeStatsModel(raw, "unallocated");
    expect(bars(m)).toEqual({ AA: 4, BB: 4, CC: 5, EE: 1 });
    expect(m.averages.perShift.CALL).toBeCloseTo(3.5);
    expect(m.averages.totalHours).toBeCloseTo(35);
    const z = (id: string) => m.data.find((d) => d.staffId === id)!.displayDeviation.perShift.CALL;
    expect(z("BB")).toBeCloseTo(z("AA"));
    expect(z("CC")).toBeGreaterThan(z("AA"));
    expect(m.leftOut).toEqual([{ staffId: "DD", initials: "DD", employmentTypeId: "et", ftePercentage: 1, hasFte: true }]);
    expect(m.data.find((d) => d.staffId === "CC")!.ftePercentage).toBe(0.8); // still their FTE
  });

  it("raw and per FTE don't look at allocations", () => {
    const none = { ...raw, staff: raw.staff.map((p) => ({ ...p, allocated: 0 })) };
    for (const per of ["raw", "fte"] as const) expect(computeStatsModel(raw, per)).toEqual(computeStatsModel(none, per));
    expect(bars(computeStatsModel(raw, "fte"))).toEqual({ AA: 4, BB: 2, CC: 3.75, DD: 5, EE: 1 });
  });
});

describe("assembleEquityModel — off-shift handling", () => {
  it("excludes off shifts from tallies and hours but still emits the staff row", () => {
    const model = assembleEquityModel({
      fairness: fairness([metric("p3", "CC", 1.0)]),
      staff: [{ id: "p3", name: "Cara", isAutoScheduled: true, ftePercentage: 1.0, employmentTypeId: "et-fte", employmentTypeName: "FTE" }],
      assignments: [{ staffId: "p3", shiftTypeId: "off", date: "2026-06-08", code: "OFF", isOffShift: true }],
      shiftTypes: SHIFT_TYPES,
      overrides: [],
      holidays: [],
      weekendStartDow: 6,
    });
    expect(model.data).toHaveLength(1);
    expect(model.data[0].shiftTally).toEqual({});
    expect(model.data[0].totalHours).toBe(0);
    expect(model.shiftCodes).toEqual([]);
  });
});

describe("assembleEquityModel — holiday hours", () => {
  // weekday/weekend/holiday hours all differ, to prove the right one is picked
  // and that holiday takes precedence over weekend.
  const HSHIFTS: AssembleShiftType[] = [
    { id: "work", countsTowardFte: true, defaultHours: 10, defaultHoursWeekend: 5, defaultHoursHoliday: 2 },
  ];
  // 2026-06-03 Wed (weekday), 2026-06-06 Sat (weekend).
  function totalHours(date: string, holidays: string[], weekendStartDow = 6): number {
    const model = assembleEquityModel({
      fairness: fairness([metric("p1", "AA", 1.0)]),
      staff: [{ id: "p1", name: "A", isAutoScheduled: true, ftePercentage: 1.0, employmentTypeId: "et-fte", employmentTypeName: "FTE" }],
      assignments: [{ staffId: "p1", shiftTypeId: "work", date, code: "WORK", isOffShift: false }],
      shiftTypes: HSHIFTS,
      overrides: [],
      holidays: holidays.map((d) => ({ date: d })),
      weekendStartDow,
    });
    return model.data.find((d) => d.staffId === "p1")!.totalHours;
  }

  it("uses weekday hours on a normal weekday", () => {
    expect(totalHours("2026-06-03", [])).toBe(10);
  });
  it("uses weekend hours on a normal weekend", () => {
    expect(totalHours("2026-06-06", [])).toBe(5);
  });
  it("card #215: a Friday + Saturday weekend from Settings moves the weekend hours", () => {
    expect(totalHours("2026-06-05", [], 5)).toBe(5); // Fri
    expect(totalHours("2026-06-06", [], 5)).toBe(5); // Sat
    expect(totalHours("2026-06-07", [], 5)).toBe(10); // Sun is a weekday now
  });
  it("uses holiday hours on a holiday weekday (holiday wins over weekday)", () => {
    expect(totalHours("2026-06-03", ["2026-06-03"])).toBe(2);
  });
  it("uses holiday hours when a holiday falls on a weekend (holiday wins over weekend)", () => {
    expect(totalHours("2026-06-06", ["2026-06-06"])).toBe(2);
  });
});
