import { describe, it, expect } from "vitest";
import { placedValue, bulkPick, hardChecks, type HardCheckInput, type ReviewPick } from "../merge-review";
import type { DiffRow } from "../merge-file-diff";

// Card #611 slice 4: the review's blocking and rule checks, judged on the WHOLE proposed
// schedule (live cells plus every row picked from the file), never one change at a time.

const row = (over: Partial<DiffRow> & Pick<DiffRow, "staffId" | "date">): DiffRow => ({
  class: "file-only",
  yosched: null,
  file: { kind: "shift", shiftTypeId: "or" },
  baseline: null,
  from: "staff",
  at: [],
  ...over,
} as DiffRow);
const k = (s: string, d: string) => `${s}|${d}`;

const SHIFTS = {
  or: { id: "or", code: "OR" },
  call: { id: "call", code: "CALL" },
  post: { id: "post", code: "POST" },
  x: { id: "x", code: "X" },
};

function input(over: Partial<HardCheckInput> = {}): HardCheckInput {
  return {
    rows: [],
    picks: new Map(),
    live: new Map(),
    shiftCode: (id) => SHIFTS[id as keyof typeof SHIFTS]?.code ?? id,
    staffInitials: (id) => id.toUpperCase(),
    legality: () => "ok",
    capOf: () => null,
    followers: new Map(),
    hardRuleMode: "warn",
    isWorking: (id) => id !== "x" && id !== "off",
    isAway: (id) => id === "x" || id === "off",
    dependents: () => [],
    ...over,
  };
}
const kinds = (m: Map<string, { kind: string; blocking: boolean }[]>, key: string) => (m.get(key) ?? []).map((w) => `${w.kind}${w.blocking ? "!" : ""}`);

describe("what a pick places", () => {
  it("file places the file's shift, or removes YoSched's when the file says none", () => {
    expect(placedValue(row({ staffId: "a", date: "d" }), "file")).toEqual({ change: true, shiftTypeId: "or" });
    expect(placedValue(row({ staffId: "a", date: "d", yosched: "or", file: { kind: "none" } }), "file")).toEqual({ change: true, shiftTypeId: null });
  });
  it("YoSched, skip and ask change nothing", () => {
    for (const p of ["yosched", "skip", "ask"] as ReviewPick[]) expect(placedValue(row({ staffId: "a", date: "d" }), p)).toEqual({ change: false });
  });
  it("a blank file cell or an unresolved conflict inside the file never becomes a deletion", () => {
    expect(placedValue(row({ staffId: "a", date: "d", class: "file-blank", file: null, yosched: "or" }), "file")).toEqual({ change: false });
    expect(placedValue(row({ staffId: "a", date: "d", class: "in-file-conflict", file: null, yosched: "or" }), "file")).toEqual({ change: false });
  });
  it("an in-file conflict places the option chosen", () => {
    const r = row({ staffId: "a", date: "d", class: "in-file-conflict", file: null, fileOptions: [{ kind: "shift", shiftTypeId: "or" }, { kind: "shift", shiftTypeId: "call" }] });
    expect(placedValue(r, { option: 1 })).toEqual({ change: true, shiftTypeId: "call" });
    expect(placedValue(r, { option: 5 })).toEqual({ change: false });
  });
});

describe("bulk picks", () => {
  it("bulk file leaves blank file cells and unresolved in-file conflicts as they were", () => {
    expect(bulkPick(row({ staffId: "a", date: "d", class: "file-blank", file: null }), "yosched", "file")).toBe("yosched");
    expect(bulkPick(row({ staffId: "a", date: "d", class: "in-file-conflict", file: null }), "ask", "file")).toBe("ask");
    expect(bulkPick(row({ staffId: "a", date: "d" }), "ask", "file")).toBe("file");
  });
  it("bulk YoSched or skip applies to every row; ask is kept when asked for", () => {
    expect(bulkPick(row({ staffId: "a", date: "d", class: "in-file-conflict", file: null }), "ask", "yosched")).toBe("yosched");
    expect(bulkPick(row({ staffId: "a", date: "d" }), "file", "ask")).toBe("ask");
  });
});

describe("hardChecks", () => {
  it("a locked cell always blocks, whatever the hard-rule setting", () => {
    const r = row({ staffId: "a", date: "2026-01-05", yosched: "call", class: "conflict" });
    const m = hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-05"), "file"]]), live: new Map([[k("a", "2026-01-05"), { shiftTypeId: "call", isLocked: true }]]) }));
    expect(kinds(m, k("a", "2026-01-05"))).toEqual(["locked!"]);
  });
  it("only rows picked from the file are checked", () => {
    const r = row({ staffId: "a", date: "2026-01-05" });
    const m = hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-05"), "yosched"]]), legality: () => "ineligible" }));
    expect(m.size).toBe(0);
  });
  it("not eligible, unavailable and blocked by a request warn, or block when the setting says block", () => {
    const rows = ["2026-01-05", "2026-01-06", "2026-01-07"].map((d) => row({ staffId: "a", date: d }));
    const picks = new Map(rows.map((r) => [k(r.staffId, r.date), "file" as ReviewPick]));
    const legality: HardCheckInput["legality"] = (_s, _st, d) => (d === "2026-01-05" ? "ineligible" : d === "2026-01-06" ? "unavailable" : "request-blocked");
    const warn = hardChecks(input({ rows, picks, legality }));
    expect(["2026-01-05", "2026-01-06", "2026-01-07"].map((d) => kinds(warn, k("a", d))[0])).toEqual(["ineligible", "unavailable", "request-blocked"]);
    const block = hardChecks(input({ rows, picks, legality, hardRuleMode: "block" }));
    expect(kinds(block, k("a", "2026-01-05"))).toEqual(["ineligible!"]);
  });
  it("legality sees the proposed schedule, not only the live one", () => {
    const rows = [row({ staffId: "a", date: "2026-01-05" }), row({ staffId: "a", date: "2026-01-06", file: { kind: "none" }, yosched: "x" })];
    const picks = new Map(rows.map((r) => [k(r.staffId, r.date), "file" as ReviewPick]));
    const seen: boolean[] = [];
    hardChecks(input({
      rows, picks, live: new Map([[k("a", "2026-01-06"), { shiftTypeId: "x", isLocked: false }]]),
      legality: (_s, _st, d, isAssigned) => { if (d === "2026-01-05") seen.push(isAssigned("a", "2026-01-06")); return "ok"; },
    }));
    expect(seen).toEqual([false]); // the picked removal on the 6th is part of the proposed schedule
  });
  it("a day cap counts every picked row together with the live day", () => {
    const rows = [row({ staffId: "a", date: "2026-01-05", file: { kind: "shift", shiftTypeId: "call" } }), row({ staffId: "b", date: "2026-01-05", file: { kind: "shift", shiftTypeId: "call" } })];
    const picks = new Map(rows.map((r) => [k(r.staffId, r.date), "file" as ReviewPick]));
    const m = hardChecks(input({ rows, picks, capOf: (st) => (st === "call" ? 1 : null) }));
    const flagged = ["a", "b"].filter((s) => kinds(m, k(s, "2026-01-05")).includes("day-cap"));
    expect(flagged.length).toBeGreaterThan(0);
    const one = hardChecks(input({ rows: [rows[0]], picks: new Map([[k("a", "2026-01-05"), "file"]]), capOf: (st) => (st === "call" ? 1 : null) }));
    expect(one.size).toBe(0);
  });
  it("a placed shift whose next-day follower is missing is warned, naming the follower", () => {
    const r = row({ staffId: "a", date: "2026-01-05", file: { kind: "shift", shiftTypeId: "call" } });
    const followers = new Map([["call", { followerId: "post", scope: "each_day" }]]);
    const m = hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-05"), "file"]]), followers }));
    expect(kinds(m, k("a", "2026-01-05"))).toEqual(["follower"]);
    expect(m.get(k("a", "2026-01-05"))![0].message).toMatch(/POST.*2026-01-06/);
    const ok = hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-05"), "file"]]), followers, live: new Map([[k("a", "2026-01-06"), { shiftTypeId: "post", isLocked: false }]]) }));
    expect(ok.size).toBe(0);
  });
  it("removing a follower that a shift the day before needs is warned", () => {
    const r = row({ staffId: "a", date: "2026-01-06", yosched: "post", file: { kind: "none" } });
    const followers = new Map([["call", { followerId: "post", scope: "each_day" }]]);
    const live = new Map([[k("a", "2026-01-05"), { shiftTypeId: "call", isLocked: false }], [k("a", "2026-01-06"), { shiftTypeId: "post", isLocked: false }]]);
    const m = hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-06"), "file"]]), followers, live }));
    expect(kinds(m, k("a", "2026-01-06"))).toEqual(["follower"]);
  });
  it("an off-type follower is satisfied by an empty or away next day (as approvals judge it)", () => {
    const r = row({ staffId: "a", date: "2026-01-05", file: { kind: "shift", shiftTypeId: "call" } });
    const followers = new Map([["call", { followerId: "off", scope: "each_day" }]]);
    expect(hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-05"), "file"]]), followers })).size).toBe(0);
    const worked = hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-05"), "file"]]), followers, live: new Map([[k("a", "2026-01-06"), { shiftTypeId: "or", isLocked: false }]]) }));
    expect(kinds(worked, k("a", "2026-01-05"))).toEqual(["follower"]);
  });
  it("placing a day off is not checked for eligibility or followers", () => {
    const r = row({ staffId: "a", date: "2026-01-05", file: { kind: "shift", shiftTypeId: "x" } });
    const m = hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-05"), "file"]]), legality: () => "ineligible", followers: new Map([["x", { followerId: "or", scope: "each_day" }]]) }));
    expect(m.size).toBe(0);
  });
  it("a run follower is needed only after the run's last day", () => {
    const rows = ["2026-01-05", "2026-01-06"].map((d) => row({ staffId: "a", date: d, file: { kind: "shift", shiftTypeId: "call" } }));
    const picks = new Map(rows.map((r) => [k(r.staffId, r.date), "file" as ReviewPick]));
    const followers = new Map([["call", { followerId: "post", scope: "each_run" }]]);
    const m = hardChecks(input({ rows, picks, followers }));
    expect(kinds(m, k("a", "2026-01-05"))).toEqual([]);
    expect(kinds(m, k("a", "2026-01-06"))).toEqual(["follower"]);
  });
});

describe("hardChecks after the slice 4 review (#3600)", () => {
  it("a picked removal frees its place under the day cap", () => {
    const rows = [
      row({ staffId: "a", date: "2026-01-05", yosched: "call", file: { kind: "none" }, class: "conflict" }),
      row({ staffId: "b", date: "2026-01-05", file: { kind: "shift", shiftTypeId: "call" } }),
    ];
    const picks = new Map(rows.map((r) => [k(r.staffId, r.date), "file" as ReviewPick]));
    const live = new Map([[k("a", "2026-01-05"), { shiftTypeId: "call", isLocked: false }]]);
    const m = hardChecks(input({ rows, picks, live, capOf: (st) => (st === "call" ? 1 : null) }));
    expect([...m.values()].flat().map((w) => w.kind)).not.toContain("day-cap");
  });
  it("a day off or leave is not working, for conditional availability", () => {
    const r = row({ staffId: "a", date: "2026-01-05" });
    const seen: boolean[] = [];
    hardChecks(input({
      rows: [r], picks: new Map([[k("a", "2026-01-05"), "file"]]),
      live: new Map([[k("b", "2026-01-05"), { shiftTypeId: "x", isLocked: false }]]),
      legality: (_s, _st, _d, isAssigned) => { seen.push(isAssigned("b", "2026-01-05")); return "ok"; },
    }));
    expect(seen).toEqual([false]);
  });
  it("someone whose availability depends on a changed person is checked again, on the changed row", () => {
    // c may work only while a is working; the file takes a's shift away.
    const r = row({ staffId: "a", date: "2026-01-05", yosched: "or", file: { kind: "none" }, class: "conflict" });
    const live = new Map([[k("a", "2026-01-05"), { shiftTypeId: "or", isLocked: false }], [k("c", "2026-01-05"), { shiftTypeId: "or", isLocked: false }]]);
    const legality: HardCheckInput["legality"] = (s, _st, d, isAssigned) => (s === "c" && !isAssigned("a", d) ? "unavailable" : "ok");
    const m = hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-05"), "file"]]), live, legality, dependents: (id) => (id === "a" ? ["c"] : []) }));
    expect(kinds(m, k("a", "2026-01-05"))).toEqual(["unavailable"]);
    expect(m.get(k("a", "2026-01-05"))![0].message).toMatch(/^C /);
  });
  it("a dependent already unavailable live is not reported again", () => {
    const r = row({ staffId: "a", date: "2026-01-05", yosched: "or", file: { kind: "none" }, class: "conflict" });
    const live = new Map([[k("a", "2026-01-05"), { shiftTypeId: "or", isLocked: false }], [k("c", "2026-01-05"), { shiftTypeId: "or", isLocked: false }]]);
    const m = hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-05"), "file"]]), live, legality: (s) => (s === "c" ? "unavailable" : "ok"), dependents: () => ["c"] }));
    expect(m.size).toBe(0);
  });
  it("removing the last day of a run needs the run's follower on that day", () => {
    const r = row({ staffId: "a", date: "2026-01-06", yosched: "call", file: { kind: "none" }, class: "conflict" });
    const live = new Map([[k("a", "2026-01-05"), { shiftTypeId: "call", isLocked: false }], [k("a", "2026-01-06"), { shiftTypeId: "call", isLocked: false }], [k("a", "2026-01-07"), { shiftTypeId: "post", isLocked: false }]]);
    const followers = new Map([["call", { followerId: "post", scope: "each_run" }]]);
    const m = hardChecks(input({ rows: [r], picks: new Map([[k("a", "2026-01-06"), "file"]]), live, followers }));
    expect(kinds(m, k("a", "2026-01-06"))).toEqual(["follower"]);
  });
});
