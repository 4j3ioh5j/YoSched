import { describe, it, expect, vi, beforeEach } from "vitest";
import type { NextRequest } from "next/server";

// Printed-schedule column rules and aggregate columns name shifts by ID inside their
// conditions. In-memory stand-in for the tables these routes touch; $transaction runs the
// callback against the same store and restores a snapshot if it throws. Rows hold conditions
// with ids only (the DB bridge's compat code keys are not modelled; codes are derived on read).
type Cond = { quantifier: string; categories: string[]; shiftTypeIds: string[]; exceptIds: string[] };
type Rule = { id: string; label: string; sortOrder: number; enabled: boolean; mode: string; employmentTypeIds: string[]; minFtePercentage: number | null; maxFtePercentage: number | null; conditions: Cond[] };
type Agg = { id: string; label: string; sortOrder: number; enabled: boolean; suppressMembers: boolean; isOther: boolean; employmentTypeIds: string[]; minFtePercentage: number | null; maxFtePercentage: number | null; conditions: Cond[]; conditionScope: string };
type Shift = { id: string; code: string; name: string };
const db = vi.hoisted(() => ({ rules: [] as Rule[], aggs: [] as Agg[], shifts: [] as Shift[], seq: 0 }));

vi.mock("@/lib/auth-guard", () => ({ getSession: async () => ({ error: null, session: { user: { id: "u" } } }) }));
vi.mock("@/lib/prisma", () => {
  const clone = <T,>(x: T): T => structuredClone(x);
  const printColumnRule = {
    findMany: async () => clone([...db.rules].sort((a, b) => a.sortOrder - b.sortOrder)),
    deleteMany: async () => { db.rules = []; },
    createMany: async (a: { data: Omit<Rule, "id">[] }) => { for (const d of a.data) db.rules.push({ id: `r${++db.seq}`, ...clone(d) }); },
  };
  const printAggregateColumn = {
    findUnique: async (a: { where: { id: string } }) => { const r = db.aggs.find((x) => x.id === a.where.id); return r ? clone(r) : null; },
    findMany: async () => clone([...db.aggs].sort((a, b) => a.sortOrder - b.sortOrder)),
    deleteMany: async (a?: { where?: { id?: { in: string[] } } }) => {
      const ids = a?.where?.id?.in;
      db.aggs = ids ? db.aggs.filter((r) => !ids.includes(r.id)) : [];
    },
    createMany: async (a: { data: Omit<Agg, "id">[] }) => { for (const d of a.data) db.aggs.push({ id: `g${++db.seq}`, ...clone(d) }); },
    create: async (a: { data: Omit<Agg, "id"> }) => { const r = { id: `g${++db.seq}`, ...clone(a.data) }; db.aggs.push(r); return clone(r); },
    upsert: async (a: { where: { id: string }; create: Agg; update: Omit<Agg, "id"> }) => {
      const r = db.aggs.find((x) => x.id === a.where.id);
      if (r) Object.assign(r, clone(a.update)); else db.aggs.push(clone(a.create));
      return clone(r ?? a.create);
    },
  };
  const shiftType = {
    findFirst: async () => null, // card #1261: no other shift is counted together with it
    findMany: async () => db.shifts.map((s) => ({ ...s })),
    findUnique: async (a: { where: { id: string } }) => { const s = db.shifts.find((x) => x.id === a.where.id); return s ? { ...s } : null; },
    findUniqueOrThrow: async (a: { where: { id: string } }) => ({ ...db.shifts.find((x) => x.id === a.where.id)! }),
    update: async (a: { where: { id: string }; data: Partial<Shift> }) => { const s = db.shifts.find((x) => x.id === a.where.id)!; Object.assign(s, a.data); return { ...s }; },
    delete: async (a: { where: { id: string } }) => { db.shifts = db.shifts.filter((x) => x.id !== a.where.id); },
  };
  const zero = { count: async () => 0 };
  const client = { $queryRaw: async () => [], $executeRaw: async () => 1, printColumnRule, printAggregateColumn, shiftType, staffingRequirement: zero, equityFactor: zero, countColumn: zero, assignment: zero };
  return {
    prisma: {
      ...client,
      $transaction: async (fn: (tx: typeof client) => Promise<unknown>) => {
        const snap = { rules: clone(db.rules), aggs: clone(db.aggs), shifts: clone(db.shifts) };
        try { return await fn(client); } catch (e) { db.rules = snap.rules; db.aggs = snap.aggs; db.shifts = snap.shifts; throw e; }
      },
    },
  };
});

import { PUT as putRulesById } from "../print-column-rules/by-shift-id/route";
import { GET as getRules } from "../print-column-rules/route";
import { PUT as putAggOldRoute } from "../print-aggregate-columns/by-shift-id/route";
import { PUT as putAggCriteria } from "../print-aggregate-columns/criteria/route";
import { STALE_CLIENT } from "@/lib/stale-client";
import { GET as getAggs } from "../print-aggregate-columns/route";
import { PUT as putShiftType, DELETE as deleteShiftType } from "../shift-types/route";

const req = (body: unknown) => ({ json: async () => body }) as unknown as NextRequest;
const OR = "st-or", ICU = "st-icu", CARD = "st-card", AL = "st-al";
const cond = (shiftTypeIds: string[], exceptIds: string[] = [], over: Partial<Cond> = {}): Cond => ({ quantifier: "has_any", categories: [], shiftTypeIds, exceptIds, ...over });
const rule = (label: string, conditions: Cond[], over: Partial<Rule> = {}) => ({ label, enabled: true, mode: "include", employmentTypeIds: [], minFtePercentage: null, maxFtePercentage: null, conditions, ...over });
const agg = (label: string, conditions: Cond[], over: Partial<Agg> = {}) => ({ label, enabled: true, suppressMembers: true, isOther: false, employmentTypeIds: [], minFtePercentage: null, maxFtePercentage: null, conditions, conditionScope: "month", ...over });

// Card #309: columns save through the criteria route, with each column's single rule sent as one
// Include line. The tests below were written for the by-shift-id route and still hold.
const putAggById = (r: NextRequest) =>
  r.json().then((body: { columns?: unknown }) => putAggCriteria(req(Array.isArray(body?.columns) ? {
    columns: body.columns.map((c) => (c && typeof c === "object" ? {
      ...c,
      criteria: [{ mode: "include", employmentTypeIds: (c as Agg).employmentTypeIds, minFtePercentage: (c as Agg).minFtePercentage, maxFtePercentage: (c as Agg).maxFtePercentage, conditions: (c as Agg).conditions, staffIds: [] }],
    } : c)),
  } : body)));

beforeEach(() => {
  db.shifts = [
    { id: OR, code: "OR", name: "OR" },
    { id: ICU, code: "ICU", name: "ICU" },
    { id: CARD, code: "CARD", name: "Cardiac" },
    { id: AL, code: "AL", name: "Annual leave" },
  ];
  db.rules = [{ id: "r-icu", ...rule("ICU team", [cond([], [ICU, CARD], { quantifier: "has_none", categories: ["work"] })]), sortOrder: 0 }];
  db.aggs = [
    { id: "g-or", ...agg("OR day", [cond([OR], [], {})], { conditionScope: "day", suppressMembers: false }), sortOrder: 0 },
    { id: "g-other", ...agg("Other", [], { isOther: true, suppressMembers: false }), sortOrder: 1 },
  ];
  db.seq = 0;
});

describe("GET (both tables)", () => {
  it("serves conditions with ids and the shifts' CURRENT codes derived alongside", async () => {
    db.shifts[1].code = "ICUX"; // renamed
    const rules = await (await getRules()).json();
    expect(rules[0].conditions).toEqual([{ quantifier: "has_none", categories: ["work"], shiftTypeIds: [], exceptIds: [ICU, CARD], codes: [], except: ["ICUX", "CARD"] }]);
    const aggs = await (await getAggs()).json();
    expect(aggs[0].conditions).toEqual([{ quantifier: "has_any", categories: [], shiftTypeIds: [OR], exceptIds: [], codes: ["OR"], except: [] }]);
    expect(aggs[1].conditions).toEqual([]);
  });
});

describe("PUT /api/settings/print-column-rules/by-shift-id", () => {
  it("replaces the list by id, keeps the non-shift fields, answers with ids + live codes", async () => {
    const res = await putRulesById(req({ rules: [
      rule("FB out", [], { mode: "exclude", employmentTypeIds: ["et-fb"] }),
      rule("OR or ICU", [cond([OR, ICU]), cond([], [AL], { quantifier: "has_none", categories: ["leave"] })], { minFtePercentage: 0.5 }),
    ] }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.map((r: Rule) => [r.label, r.sortOrder, r.mode, r.employmentTypeIds, r.minFtePercentage])).toEqual([["FB out", 0, "exclude", ["et-fb"], null], ["OR or ICU", 1, "include", [], 0.5]]);
    expect(body[1].conditions).toEqual([
      { quantifier: "has_any", categories: [], shiftTypeIds: [OR, ICU], exceptIds: [], codes: ["OR", "ICU"], except: [] },
      { quantifier: "has_none", categories: ["leave"], shiftTypeIds: [], exceptIds: [AL], codes: [], except: ["AL"] },
    ]);
    expect(db.rules).toHaveLength(2);
    expect(db.rules[1].conditions[0].shiftTypeIds).toEqual([OR, ICU]);
  });

  it("drops selector-less conditions; an empty list clears every rule", async () => {
    expect((await putRulesById(req({ rules: [rule("x", [cond([], [], { quantifier: "has_none" })])] }))).status).toBe(200);
    expect(db.rules[0].conditions).toEqual([]);
    expect((await putRulesById(req({ rules: [] }))).status).toBe(200);
    expect(db.rules).toEqual([]);
  });

  it("a code where an id belongs (pre-id-link tab) → 409 stale-client, nothing written", async () => {
    const before = structuredClone(db.rules);
    const res = await putRulesById(req({ rules: [rule("x", [cond(["OR"])])] }));
    expect(res.status).toBe(409);
    expect((await res.json()).reason).toBe("stale-client");
    expect(db.rules).toEqual(before);
  });

  it("a codes/except key, a legacy shiftCodes/shiftMatch key, an unknown id, a duplicate, bad shapes → 400, nothing written", async () => {
    const before = structuredClone(db.rules);
    expect((await putRulesById(req({ rules: [rule("x", [{ quantifier: "has_any", categories: [], codes: ["OR"], except: [] } as unknown as Cond])] }))).status).toBe(400);
    expect((await putRulesById(req({ rules: [{ ...rule("x", []), shiftCodes: ["OR"], shiftMatch: "any" }] }))).status).toBe(400);
    const unknown = await putRulesById(req({ rules: [rule("x", [cond(["st-nope"])])] }));
    expect(unknown.status).toBe(400);
    expect((await unknown.json()).reason).toBe("unknown-shift");
    expect((await putRulesById(req({ rules: [rule("x", [cond([OR, OR])])] }))).status).toBe(400);
    expect((await putRulesById(req({ rules: [rule("x", "nope" as unknown as Cond[])] }))).status).toBe(400);
    expect((await putRulesById(req({ rules: ["nope"] }))).status).toBe(400);
    expect((await putRulesById(req({}))).status).toBe(400);
    expect(db.rules).toEqual(before);
  });

  it("rename ICU→ICUX, create a NEW shift as ICU: a save naming the old shift's id keeps the rule on it, never on the new ICU", async () => {
    expect((await putShiftType(req({ id: ICU, code: "ICUX", name: "ICU" }))).status).toBe(200);
    db.shifts.push({ id: "st-new", code: "ICU", name: "New" });
    const res = await putRulesById(req({ rules: [rule("ICU team", [cond([], [ICU, CARD], { quantifier: "has_none", categories: ["work"] })])] }));
    expect(res.status).toBe(200);
    expect(db.rules[0].conditions[0].exceptIds).toEqual([ICU, CARD]);
    expect((await res.json())[0].conditions[0].except).toEqual(["ICUX", "CARD"]);
    expect(JSON.stringify(db.rules)).not.toContain("st-new");
  });
});

describe("PUT /api/settings/print-aggregate-columns/by-shift-id (card #309: old tabs)", () => {
  it("answers 409 reload and writes nothing", async () => {
    const before = structuredClone(db.aggs);
    const res = await putAggOldRoute();
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual(STALE_CLIENT);
    expect(db.aggs).toEqual(before);
  });
});

describe("PUT /api/settings/print-aggregate-columns/criteria", () => {
  it("replaces the list by id; a catch-all keeps no old single rule and never suppresses", async () => {
    const res = await putAggById(req({ columns: [
      agg("ICU", [cond([ICU])], { conditionScope: "day" }),
      null,
      agg("Rest", [cond([OR])], { isOther: true, suppressMembers: true, employmentTypeIds: ["et"], minFtePercentage: 0.5, conditionScope: "day" }),
    ] }));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.map((c: Agg) => [c.label, c.sortOrder, c.isOther, c.suppressMembers, c.conditionScope, c.employmentTypeIds, c.minFtePercentage])).toEqual([
      ["ICU", 0, false, true, "day", [], null],
      ["Rest", 1, true, false, "day", [], null], // its rule line makes the scope apply
    ]);
    expect(body[1].criteria).toHaveLength(1);
    expect(body[0].conditions).toEqual([{ quantifier: "has_any", categories: [], shiftTypeIds: [ICU], exceptIds: [], codes: ["ICU"], except: [] }]);
    expect(body[1].conditions).toEqual([]);
  });

  it("code-as-id → 409 even on a catch-all column (stale tab); codes key → 400; unknown id → 400; nothing written", async () => {
    const before = structuredClone(db.aggs);
    expect((await putAggById(req({ columns: [agg("x", [cond(["OR"])], { isOther: true })] }))).status).toBe(409);
    expect((await putAggById(req({ columns: [agg("x", [{ quantifier: "has_any", categories: [], codes: ["OR"], except: [] } as unknown as Cond])] }))).status).toBe(400);
    expect((await putAggById(req({ columns: [agg("x", [cond(["st-nope"])])] }))).status).toBe(400);
    expect((await putAggById(req({ columns: "nope" }))).status).toBe(400);
    expect(db.aggs).toEqual(before);
  });
});


describe("PUT /api/settings/print-aggregate-columns/criteria keeps column ids (card #300)", () => {
  it("columns sent with ids keep them across save → reorder → save; new columns get new ids; omitted ones go", async () => {
    db.aggs = [];
    const first = await (await putAggById(req({ columns: [agg("A", [cond([ICU])]), agg("B", [cond([OR])]), agg("C", [], { isOther: true })] }))).json();
    const [a, b, c] = first.map((x: Agg) => x.id);
    const second = await (await putAggById(req({ columns: [{ ...agg("B", [cond([OR])]), id: b }, { ...agg("A2", [cond([ICU])]), id: a }, agg("D", [cond([CARD])])] }))).json();
    expect(second.map((x: Agg) => [x.id, x.label, x.sortOrder]).slice(0, 2)).toEqual([[b, "B", 0], [a, "A2", 1]]);
    expect(second[2].id).not.toBe(c);
    expect(db.aggs.some((x) => x.id === c)).toBe(false);
  });

  it("an old tab sending no ids recreates every column; a forged id is never written; duplicate ids → 400", async () => {
    db.aggs = [];
    const first = await (await putAggById(req({ columns: [agg("A", [cond([ICU])])] }))).json();
    const again = await (await putAggById(req({ columns: [agg("A", [cond([ICU])])] }))).json();
    expect(again[0].id).not.toBe(first[0].id);
    const forged = await (await putAggById(req({ columns: [{ ...agg("A", [cond([ICU])]), id: "forged" }] }))).json();
    expect(forged[0].id).not.toBe("forged");
    const before = structuredClone(db.aggs);
    const dup = await putAggById(req({ columns: [{ ...agg("A", []), id: forged[0].id }, { ...agg("B", []), id: forged[0].id }] }));
    expect(dup.status).toBe(400);
    expect(db.aggs).toEqual(before);
  });
});

describe("DELETE /api/settings/shift-types", () => {
  it("409 print-column-linked while a rule (even via exceptIds) or an aggregate column names the shift; 200 after removal", async () => {
    const r1 = await deleteShiftType(req({ id: CARD })); // named only in the rule's exceptIds
    expect(r1.status).toBe(409);
    expect(await r1.json()).toEqual({ error: "Cannot delete: Printed Schedule Columns has a rule using CARD. Remove it there first.", reason: "print-column-linked" });
    const r2 = await deleteShiftType(req({ id: OR })); // named by the aggregate column
    expect(r2.status).toBe(409);
    expect((await r2.json()).reason).toBe("print-column-linked");
    expect(db.shifts).toHaveLength(4);

    expect((await putAggById(req({ columns: [agg("Other", [], { isOther: true })] }))).status).toBe(200);
    expect((await deleteShiftType(req({ id: OR }))).status).toBe(200);
    expect((await deleteShiftType(req({ id: AL }))).status).toBe(200); // never referenced
    expect((await deleteShiftType(req({ id: CARD }))).status).toBe(409); // still in the rule
  });
});

describe("card #309: rule lines through the criteria route", () => {
  const line = (over: Record<string, unknown> = {}) => ({ mode: "include", employmentTypeIds: [], minFtePercentage: null, maxFtePercentage: null, conditions: [], staffIds: [], ...over });
  it("saves Include/Exclude lines; legacy fields kept as stored when one Include line cannot express them; base snapshot written", async () => {
    db.aggs = [];
    const first = await (await putAggById(req({ columns: [agg("Other", [cond([ICU])], { maxFtePercentage: 0.5 })] }))).json();
    const id = first[0].id;
    expect(db.aggs[0]).toMatchObject({ maxFtePercentage: 0.5, conditions: [cond([ICU])] }); // one Include line → mirrored
    const res = await putAggCriteria(req({ columns: [{ ...agg("Other", []), id, isOther: true, criteria: [
      line({ mode: "exclude", conditions: [cond([ICU]), cond([], [ICU], { quantifier: "has_none", categories: ["work"] })] }),
      line({ staffIds: ["removed-person"] }),
    ] }] }));
    expect(res.status).toBe(200);
    const row = db.aggs[0] as Agg & { criteria: unknown; criteriaBase: unknown };
    expect(row.criteria).toHaveLength(2);
    expect((row.criteria as { staffIds: string[] }[])[1].staffIds).toEqual(["removed-person"]); // never pruned
    expect(row.employmentTypeIds).toEqual([]); // a catch-all has no single rule
    const { liveCriteria } = await import("@/lib/print-criteria");
    expect(liveCriteria(row)).toHaveLength(2);
  });

  it("a shift named only inside a rule line cannot be deleted", async () => {
    db.rules = [];
    db.aggs = [];
    await putAggCriteria(req({ columns: [{ ...agg("Other", []), isOther: true, criteria: [line({ mode: "exclude", conditions: [cond([CARD])] }), line({ staffIds: ["p"] })] }] }));
    expect(db.aggs[0].conditions).toEqual([]);
    expect((await deleteShiftType(req({ id: CARD }))).status).toBe(409);
  });

  it("refuses FTE min above max and writes nothing", async () => {
    const before = structuredClone(db.aggs);
    const res = await putAggCriteria(req({ columns: [{ ...agg("X", []), criteria: [line({ minFtePercentage: 0.9, maxFtePercentage: 0.1 })] }] }));
    expect(res.status).toBe(400);
    expect(db.aggs).toEqual(before);
  });
});
