import { describe, it, expect } from "vitest";
import { spreadGroupKey, normalizeSpreadGroup, spreadGroupError, mixWeight, SPREAD_GROUP_MAX } from "../spread-groups";
import { spacingLoad, spacingChange, spreadPenalty, spreadChange, addDays } from "../shift-balance";

// Card #854 (the owner): "Spread out as much as possible" spaces a person's marked shifts within
// their SPACING GROUP. Main ('') is the default group; shifts in different groups only keep a
// short preferred gap (spreadMixGapDays), ranked before the same-group spacing everywhere.

describe("group names (card #854)", () => {
  it("the key is trimmed and case-blind; Main in any case is the default group ''", () => {
    expect(spreadGroupKey(" Calls ")).toBe("calls");
    expect(spreadGroupKey("CALLS")).toBe(spreadGroupKey("calls"));
    for (const m of ["", "Main", " main ", "MAIN"]) expect(spreadGroupKey(m)).toBe("");
    expect(spreadGroupKey(undefined)).toBe("");
    expect(spreadGroupKey(null)).toBe("");
  });

  it("the stored form is trimmed, keeps its case, and Main is stored as ''", () => {
    expect(normalizeSpreadGroup("  ORC only ")).toBe("ORC only");
    expect(normalizeSpreadGroup(" Main")).toBe("");
  });

  it("checks only a present key: a string of at most 30 characters, no control characters", () => {
    expect(spreadGroupError({})).toBeNull();
    expect(spreadGroupError({ spreadGroup: "" })).toBeNull();
    expect(spreadGroupError({ spreadGroup: "x".repeat(SPREAD_GROUP_MAX) })).toBeNull();
    expect(spreadGroupError({ spreadGroup: ` ${"x".repeat(SPREAD_GROUP_MAX)} ` })).toBeNull(); // trimmed first
    expect(spreadGroupError({ spreadGroup: "x".repeat(SPREAD_GROUP_MAX + 1) })).toMatch(/30/);
    expect(spreadGroupError({ spreadGroup: "a\nb" })).not.toBeNull();
    expect(spreadGroupError({ spreadGroup: 3 })).not.toBeNull();
    expect(spreadGroupError({ spreadGroup: null })).not.toBeNull();
  });
});

describe("the mixed-group weight (card #854)", () => {
  it("is 0 at or beyond the gap, and with the gap off", () => {
    expect(mixWeight(3, 3)).toBe(0);
    expect(mixWeight(5, 3)).toBe(0);
    expect(mixWeight(1, 0)).toBe(0);
    expect(mixWeight(1, 1)).toBe(0);
  });
  it("one neighbor a day away outweighs two neighbors two days away (review #5784)", () => {
    expect(mixWeight(1, 3)).toBeGreaterThan(2 * mixWeight(2, 3));
    expect(mixWeight(2, 3)).toBeGreaterThan(0);
  });
});

const D = (n: number) => addDays("2025-05-01", n - 1); // day n of May 2025
const cmpTuple = (a: readonly number[], b: readonly number[]) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i]; return 0; };
const groupsFrom = (m: Record<number, string>) => (d: string): string | undefined => {
  for (const [k, g] of Object.entries(m)) if (D(Number(k)) === d) return g;
  return undefined;
};

describe("spacing as [mixed, same group] (card #854)", () => {
  it("one group: 'same' is exactly the old pooled penalty and change, 'mixed' is 0", () => {
    const g = groupsFrom({ 3: "", 7: "", 20: "" });
    const marked = (d: string) => g(d) !== undefined;
    for (const radius of [1, 7, 14]) for (const mix of [0, 3, 14]) {
      expect(spacingLoad(g, "", D(10), radius, mix)).toEqual([0, spreadPenalty(marked, D(10), radius)]);
      const after = new Map<string, string | undefined>([[D(7), undefined], [D(12), ""]]);
      const old = spreadChange(marked, new Map([[D(7), false], [D(12), true]]), radius);
      expect(spacingChange(g, after, radius, mix)).toEqual([0, old]);
    }
  });

  it("another group counts only as 'mixed', and only inside the gap", () => {
    const g = groupsFrom({ 9: "call" });
    expect(spacingLoad(g, "orc", D(10), 14, 3)).toEqual([mixWeight(1, 3), 0]);
    expect(spacingLoad(g, "orc", D(12), 14, 3)).toEqual([0, 0]);
    expect(spacingLoad(g, "orc", D(10), 14, 0)).toEqual([0, 0]);
  });

  it("review #5782's swap is refused: a big same-group gain never buys a mixed pair", () => {
    // A: S on 1 and 3, T on 10. B: S on 11. Swap S 3 ↔ 11 (A takes 11, B takes 3).
    const A = groupsFrom({ 1: "s", 3: "s", 10: "t" }), B = groupsFrom({ 11: "s" });
    const dA = spacingChange(A, new Map([[D(3), undefined], [D(11), "s"]]), 14, 3);
    const dB = spacingChange(B, new Map([[D(11), undefined], [D(3), "s"]]), 14, 3);
    const total = [dA[0] + dB[0], dA[1] + dB[1]];
    expect(total[1]).toBeLessThan(0); // the same-group spacing improves a lot …
    expect(total[0]).toBeGreaterThan(0); // … but T on 10 and S on 11 become a mixed pair
    expect(cmpTuple(total, [0, 0])).toBeGreaterThan(0); // so the ordered key says no
  });

  it("the reach covers the gap even when the spacing reach is shorter", () => {
    const g = groupsFrom({ 1: "t" });
    // radius 1, gap 14: placing S on day 12 is 11 days from T: still inside the gap.
    expect(spacingChange(g, new Map([[D(12), "s"]]), 1, 14)[0]).toBeGreaterThan(0);
  });

  it("placement and repairs agree: ranking two days by load = ranking them by change", () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let t = 0; t < 300; t++) {
      const m: Record<number, string> = {};
      for (let d = 1; d <= 40; d++) { const r = rnd(); if (r < 0.15) m[d] = "a"; else if (r < 0.25) m[d] = "b"; }
      const g = groupsFrom(m);
      const radius = 1 + Math.floor(rnd() * 14), gap = Math.floor(rnd() * 8), grp = rnd() < 0.5 ? "a" : "b";
      const free = Array.from({ length: 40 }, (_, i) => i + 1).filter((d) => !m[d]);
      if (free.length < 2) continue;
      const d1 = D(free[Math.floor(rnd() * free.length)]), d2 = D(free[Math.floor(rnd() * free.length)]);
      const byLoad = Math.sign(cmpTuple(spacingLoad(g, grp, d1, radius, gap), spacingLoad(g, grp, d2, radius, gap)));
      const byChange = Math.sign(cmpTuple(spacingChange(g, new Map([[d1, grp]]), radius, gap), spacingChange(g, new Map([[d2, grp]]), radius, gap)));
      expect(byChange).toBe(byLoad);
    }
  });
});

describe("the gap between groups is a Settings value (card #854)", () => {
  it("defaults to 3; 0 (off) to 14 whole days are accepted; the lenient read falls back to 3", async () => {
    const { TUNING_DEFAULTS, tuningError, readTuning, validateTuningBody } = await import("../scheduler-tuning");
    expect(TUNING_DEFAULTS.spreadMixGapDays).toBe(3);
    for (const ok of [0, 1, 14]) expect(tuningError("spreadMixGapDays", ok)).toBeNull();
    for (const bad of [-1, 15, 2.5, "3", null]) expect(tuningError("spreadMixGapDays", bad)).not.toBeNull();
    expect(validateTuningBody({ spreadMixGapDays: 20 })).toMatch(/spreadMixGapDays/);
    expect(readTuning({ spreadMixGapDays: 0 }).spreadMixGapDays).toBe(0);
    expect(readTuning({ spreadMixGapDays: 99 }).spreadMixGapDays).toBe(3);
    expect(readTuning(null).spreadMixGapDays).toBe(3);
  });
});
