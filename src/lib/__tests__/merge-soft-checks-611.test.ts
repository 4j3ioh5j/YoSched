import { describe, it, expect } from "vitest";
import { softChecks, type SoftCheckInput } from "../merge-soft-checks";

// Card #611 slice 5: the everyday checks (the grid's cell rules, day staffing and shift counts,
// pay-period hours) on the SERVER, on the whole proposed schedule. Only what the changes add or
// make worse is reported; each warning's id names the rule, where it is and its value.

type Map2 = ReadonlyMap<string, { shiftTypeId: string; code: string }>;
const live = new Map([["a:2026-01-05", { shiftTypeId: "call", code: "CALL" }]]);
const base = (over: Partial<SoftCheckInput> = {}): SoftCheckInput => ({
  changes: [],
  live,
  codeOf: (id) => id.toUpperCase(),
  cellCheck: () => [],
  dayCheck: () => [],
  hoursCheck: () => null,
  periodOf: () => "pp1",
  hardRuleMode: "warn",
  ...over,
});
const count = (m: Map2, date: string) => [...m.keys()].filter((k) => k.endsWith(date)).length;

describe("softChecks", () => {
  it("a day that becomes understaffed is reported once, on a changed row of that day", () => {
    const r = softChecks(base({
      changes: [{ staffId: "a", date: "2026-01-05", shiftTypeId: null }],
      dayCheck: (d, m) => (count(m, d) < 1 ? [`${d}: 0 of 1 CALL`] : []),
    }));
    expect(r.get("a|2026-01-05")?.map((w) => [w.kind, w.id, w.blocking])).toEqual([["staffing", "staffing|2026-01-05|2026-01-05: 0 of 1 CALL", false]]);
  });
  it("a day already short is not reported again; one made WORSE is (the count is in the message)", () => {
    const two = new Map([["a:2026-01-05", { shiftTypeId: "call", code: "CALL" }], ["b:2026-01-05", { shiftTypeId: "call", code: "CALL" }]]);
    const dayCheck = (d: string, m: Map2) => { const n = count(m, d); return n < 3 ? [`${d}: ${n} of 3 CALL`] : []; };
    expect(softChecks(base({ live: two, changes: [{ staffId: "c", date: "2026-01-05", shiftTypeId: "or" }], dayCheck })).size).toBe(0);
    const worse = softChecks(base({ live: two, changes: [{ staffId: "a", date: "2026-01-05", shiftTypeId: null }], dayCheck }));
    expect(worse.get("a|2026-01-05")?.[0].message).toBe("2026-01-05: 1 of 3 CALL");
  });
  it("pay-period hours: a new over or under is reported on the person's first changed row in that period", () => {
    const r = softChecks(base({
      changes: [{ staffId: "a", date: "2026-01-07", shiftTypeId: "or" }, { staffId: "a", date: "2026-01-06", shiftTypeId: "or" }],
      hoursCheck: (s, pp, m) => (count(new Map([...m].filter(([k]) => k.startsWith(`${s}:`))), "") > 2 ? `${s} over in ${pp}` : null),
    }));
    expect(r.get("a|2026-01-06")?.map((w) => [w.kind, w.id])).toEqual([["hours", "hours|a|pp1|a over in pp1"]]);
    expect(r.get("a|2026-01-07")).toBeUndefined();
  });
  it("a cell rule the change causes on the next day is reported on the changed row; it blocks only in block mode", () => {
    const cellCheck = (s: string, d: string, m: Map2) => (d === "2026-01-06" && m.get(`${s}:2026-01-05`)?.shiftTypeId === "call" && m.get(`${s}:${d}`) ? [`${s} works after CALL`] : []);
    const changes = [{ staffId: "a", date: "2026-01-06", shiftTypeId: "or" }];
    const warn = softChecks(base({ changes, cellCheck }));
    expect(warn.get("a|2026-01-06")?.map((w) => [w.kind, w.id, w.blocking])).toEqual([["rule", "rule|a|2026-01-06|a works after CALL", false]]);
    expect(softChecks(base({ changes, cellCheck, hardRuleMode: "block" })).get("a|2026-01-06")?.[0].blocking).toBe(true);
  });
  it("a change that fixes a live problem adds nothing", () => {
    const r = softChecks(base({
      live: new Map(),
      changes: [{ staffId: "a", date: "2026-01-05", shiftTypeId: "call" }],
      dayCheck: (d, m) => (count(m, d) < 1 ? [`${d}: 0 of 1 CALL`] : []),
    }));
    expect(r.size).toBe(0);
  });
});
