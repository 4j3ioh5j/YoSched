import { describe, it, expect } from "vitest";
import { serverCheckFns } from "../merge-check-fns";
import type { AutoScheduleInput } from "../auto-scheduler";

// Card #611 slice 5 review (#3617): the server's hours check uses the real helpers. The auto-
// schedule input gives fixed-hour staff ftePercentage 0 (no FTE %); their target must be their
// fixed hours, as on the grid, not zero.

const shift = { id: "or", code: "OR", name: "OR", defaultHours: 41, defaultHoursWeekend: null, defaultHoursHoliday: null, countsTowardFte: true, countsAsHolidayWork: false, isLeave: false, isOffShift: false, ignoresWorkingDays: true };
const auto = (person: Record<string, unknown>) => ({
  staff: [{ id: "a", initials: "AA", availabilityRules: [], ...person }],
  shiftTypes: [shift],
  payPeriods: [{ startDate: "2026-12-06", endDate: "2026-12-19", targetHours: 80 }],
  holidays: [],
  staffOverrides: [],
  schedulingPreferences: {},
  followRules: [],
  scheduleRequests: [],
  staffingRequirements: [],
}) as unknown as AutoScheduleInput;
const grid = (n: number) => new Map(Array.from({ length: n }, (_, i) => [`a:2026-12-0${7 + i}`, { shiftTypeId: "or", code: "OR" }] as const));

describe("serverCheckFns hours", () => {
  it("fixed-hour staff are held to their fixed hours (82 against 80 warns)", () => {
    const f = serverCheckFns(auto({ ftePercentage: 0, fixedHoursPerPp: 80 }));
    const pp = f.periodOf("2026-12-07")!;
    expect(f.hoursCheck("a", pp, grid(2))).toMatch(/82/);
  });
  it("an FTE person is held to the period's target times their FTE", () => {
    const f = serverCheckFns(auto({ ftePercentage: 1, fixedHoursPerPp: null }));
    expect(f.hoursCheck("a", f.periodOf("2026-12-07")!, grid(2))).toMatch(/82/);
  });
  it("someone with neither an FTE nor fixed hours gets no hours warning", () => {
    const f = serverCheckFns(auto({ ftePercentage: 0, fixedHoursPerPp: null }));
    expect(f.hoursCheck("a", f.periodOf("2026-12-07")!, grid(2))).toBeNull();
  });
});
