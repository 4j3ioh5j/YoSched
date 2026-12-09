import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #854: the input bundle carries each shift's spacing group and the gap between groups, and
// the forward context reaches as far as that gap when the marked shifts span two or more groups.
// (One group: the gap never acts, so only the spacing reach counts.)

const db = vi.hoisted(() => ({ prefs: null as Record<string, unknown> | null, calls: [] as { where: unknown }[], shifts: [] as Record<string, unknown>[] }));
const D = (s: string) => new Date(s + "T00:00:00Z");

vi.mock("@/lib/pay-periods-server", () => ({ getPayPeriods: async () => [] }));
vi.mock("@/lib/prisma", () => {
  const empty = { findMany: async () => [], findFirst: async () => null };
  const assignment = { findMany: async (a: { where: unknown }) => { db.calls.push({ where: a.where }); return []; } };
  const shiftType = { findMany: async () => db.shifts };
  const schedulingPreferences = { findFirst: async () => db.prefs };
  const prisma = new Proxy({ assignment, shiftType, schedulingPreferences } as Record<string, unknown>, { get: (t, k: string) => t[k] ?? empty });
  return { prisma };
});

import { buildAutoScheduleInput } from "../build-auto-schedule-input";
import { TUNING_DEFAULTS } from "../scheduler-tuning";

const PPS = [{ startDate: D("2026-11-15"), endDate: D("2026-11-28"), targetHours: 80 }];
const build = () => buildAutoScheduleInput("2026-11-15", "2026-11-28", { payPeriods: PPS as never });
const spreadReadEnd = () => {
  const c = db.calls.find((x) => JSON.stringify(x.where).includes('"gt"'))!.where as { date: { gt: Date; lte: Date } };
  return [c.date.gt.toISOString().slice(0, 10), c.date.lte.toISOString().slice(0, 10)];
};

beforeEach(() => { db.prefs = null; db.calls = []; });

beforeEach(() => {
  db.prefs = null; db.calls = [];
  db.shifts = [{ id: "st-call", code: "CALL", spreadOverMonth: true, spreadGroup: "" }, { id: "st-orc", code: "ORC", spreadOverMonth: true, spreadGroup: "ORC only" }];
});

describe("input bundle for card #854", () => {
  it("passes each shift's spacing group and the saved gap", async () => {
    db.prefs = { id: "default", spreadMixGapDays: 5 };
    const input = await build();
    expect(input.shiftTypes.map((s) => [s.id, s.spreadGroup])).toEqual([["st-call", ""], ["st-orc", "ORC only"]]);
    expect(input.schedulingPreferences.spreadMixGapDays).toBe(5);
    expect(TUNING_DEFAULTS.spreadMixGapDays).toBe(3);
  });

  it("two groups: a gap longer than the spacing reach reads that far past the run", async () => {
    db.prefs = { id: "default", spreadRadiusDays: 1, spreadMixGapDays: 14 };
    await build();
    expect(spreadReadEnd()).toEqual(["2026-11-28", "2026-12-12"]);
  });

  it("one group (Main in any spelling): the gap never acts, so only the reach counts", async () => {
    db.shifts = [{ id: "st-call", code: "CALL", spreadOverMonth: true, spreadGroup: "" }, { id: "st-orc", code: "ORC", spreadOverMonth: true, spreadGroup: " main " }];
    db.prefs = { id: "default", spreadRadiusDays: 1, spreadMixGapDays: 14 };
    await build();
    expect(spreadReadEnd()).toEqual(["2026-11-28", "2026-11-29"]);
  });
});
