import { describe, it, expect } from "vitest";
import { reconcileRows, rowsLeft, leftText, notKeptWhy, pairingsToRemember, type ReconcileInput, type ReconcileState } from "../merge-reconcile";
import { MERGE_SKIP } from "../merge-skip";

// Card #993 P3b (mockup M1b): one row per question, every row needs a choice, every pairing is
// remembered except what cannot be (Don't import, a header name, a non-person column, no permission).

const Q: ReconcileInput = {
  unknownCodes: [{ text: "Call*", normalized: "CALL*" }],
  unknownNames: [{ text: "R.Mc", normalized: "R.MC" }],
  unmatched: [{ sheet: "JAN", col: 3, header: "Kim Z", reason: "x" }, { sheet: "FEB", col: 3, header: "Kim Z", reason: "x" }, { sheet: "JAN", col: 4, header: "Extra", reason: "x" }],
  dateSheets: [{ sheet: "JAN" }],
};
const EMPTY: ReconcileState = { codes: {}, names: {}, columns: {}, dateCols: {} };
const ALL: ReconcileState = { codes: { "CALL*": "call" }, names: { "R.MC": "rmc" }, columns: { "Kim Z": { kind: "staff", staffId: "kz" }, Extra: { kind: "ded", shiftTypeId: "icu" } }, dateCols: { JAN: 0 } };
const O = { mayRemember: true, headers: [{ headers: ["DATE", "Kim Z", "Extra"] }], codeAliases: {}, staffAliases: {} };

describe("the rows", () => {
  it("shifts, staff, columns (one per header), then date columns", () => {
    expect(reconcileRows(Q, EMPTY).map((r) => [r.kind, r.text])).toEqual([["shift", "Call*"], ["staff", "R.Mc"], ["column", "Kim Z"], ["column", "Extra"], ["date", "JAN"]]);
  });
  it("each needs a choice; Don't import is one", () => {
    expect(rowsLeft(reconcileRows(Q, EMPTY))).toBe(5);
    expect(leftText(5)).toBe("Choose a pairing for each line above (5 left).");
    const skipped: ReconcileState = { ...ALL, codes: { "CALL*": MERGE_SKIP }, names: { "R.MC": MERGE_SKIP }, columns: { ...ALL.columns, Extra: { kind: "ignore" } } };
    expect(rowsLeft(reconcileRows(Q, skipped))).toBe(0);
    expect(leftText(0)).toBe("");
    expect(rowsLeft(reconcileRows(Q, { ...ALL, columns: { ...ALL.columns, Extra: "" } }))).toBe(1);
  });
});

describe("what is remembered", () => {
  it("every new pairing to a shift or a person, a column header as that person's other name", () => {
    expect(pairingsToRemember(Q, ALL, O)).toEqual([
      { kind: "code", text: "Call*", to: "call", expect: null },
      { kind: "name", text: "R.Mc", to: "rmc", expect: null },
      { kind: "name", text: "Kim Z", to: "kz", expect: null },
    ]);
  });
  it("nothing already remembered as that choice (a repeat Show saves nothing)", () => {
    expect(pairingsToRemember(Q, ALL, { ...O, codeAliases: { call: ["CALL*"] }, staffAliases: { rmc: ["r.mc"], kz: ["kim  z"] } })).toEqual([]);
  });
  it("a changed pairing names who has it now, so the server moves it (or refuses a stale list)", () => {
    expect(pairingsToRemember(Q, ALL, { ...O, codeAliases: { old: ["Call*"] }, staffAliases: { other: ["Kim Z"] } })).toEqual([
      { kind: "code", text: "Call*", to: "call", expect: "old" },
      { kind: "name", text: "R.Mc", to: "rmc", expect: null },
      { kind: "name", text: "Kim Z", to: "kz", expect: "other" },
    ]);
  });
  it("never: Don't import, a name that is a header of the file, a non-person column, the date, no permission", () => {
    const s: ReconcileState = { codes: { "CALL*": MERGE_SKIP }, names: { "R.MC": "rmc" }, columns: { "Kim Z": { kind: "ignore" }, Extra: { kind: "agg", aggId: "x" } }, dateCols: { JAN: 0 } };
    expect(pairingsToRemember(Q, s, { ...O, headers: [{ headers: ["r.mc"] }] })).toEqual([]);
    expect(pairingsToRemember(Q, ALL, { ...O, mayRemember: false })).toEqual([]);
    const rows = reconcileRows(Q, s);
    expect(rows.map((r) => notKeptWhy(r, s, { ...O, headers: [{ headers: ["r.mc"] }] }))).toEqual(["skip", "header", "skip", "not-person", null]);
    expect(reconcileRows(Q, ALL).map((r) => notKeptWhy(r, ALL, { ...O, mayRemember: false }))).toEqual(["no-permission", "no-permission", "no-permission", "not-person", null]);
  });
  it("an unanswered row is neither remembered nor explained", () => {
    expect(pairingsToRemember(Q, EMPTY, O)).toEqual([]);
    expect(reconcileRows(Q, EMPTY).map((r) => notKeptWhy(r, EMPTY, O))).toEqual([null, null, null, null, null]);
  });
});
