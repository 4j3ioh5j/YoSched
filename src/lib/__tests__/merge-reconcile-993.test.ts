import { describe, it, expect } from "vitest";
import { reconcileRows, rowsLeft, leftText, notKeptWhy, pairingsToRemember, footerText, conflictText, duplicateVerdicts, sheetChoicesKey, NOT_KEPT_TEXT, type ReconcileInput, type ReconcileState } from "../merge-reconcile";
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
  it("never: a name that is a header of the file, a column's Don't import, a non-person column, the date, no permission", () => {
    const s: ReconcileState = { codes: { "CALL*": MERGE_SKIP }, names: { "R.MC": "rmc" }, columns: { "Kim Z": { kind: "ignore" }, Extra: { kind: "agg", aggId: "x" } }, dateCols: { JAN: 0 } };
    // P3c: a code's Don't import IS remembered now.
    expect(pairingsToRemember(Q, s, { ...O, headers: [{ headers: ["r.mc"] }] })).toEqual([{ kind: "code", text: "Call*", to: MERGE_SKIP, expect: null }]);
    expect(pairingsToRemember(Q, ALL, { ...O, mayRemember: false })).toEqual([]);
    const rows = reconcileRows(Q, s);
    expect(rows.map((r) => notKeptWhy(r, s, { ...O, headers: [{ headers: ["r.mc"] }] }))).toEqual([null, "header", "skip", "not-person", null]);
    expect(NOT_KEPT_TEXT.skip).toBe("This import only: save the columns as a layout to keep them.");
    expect(reconcileRows(Q, ALL).map((r) => notKeptWhy(r, ALL, { ...O, mayRemember: false }))).toEqual(["no-permission", "no-permission", "no-permission", "not-person", null]);
  });
  it("an unanswered row is neither remembered nor explained", () => {
    expect(pairingsToRemember(Q, EMPTY, O)).toEqual([]);
    expect(reconcileRows(Q, EMPTY).map((r) => notKeptWhy(r, EMPTY, O))).toEqual([null, null, null, null, null]);
  });
});

describe("card #993 P3c: Don't import remembered", () => {
  const SKIP: ReconcileState = { ...ALL, codes: { "CALL*": MERGE_SKIP }, names: { "R.MC": MERGE_SKIP } };
  it("a code's or a name's Don't import is remembered like any pairing", () => {
    expect(pairingsToRemember(Q, SKIP, O)).toEqual([
      { kind: "code", text: "Call*", to: MERGE_SKIP, expect: null },
      { kind: "name", text: "R.Mc", to: MERGE_SKIP, expect: null },
      { kind: "name", text: "Kim Z", to: "kz", expect: null },
    ]);
  });
  it("a text remembered as Don't import is named as such: nothing to save again, and a change moves it", () => {
    const o = { ...O, skipTexts: { codes: ["CALL*"], names: ["R.MC", "KIM Z"] } };
    expect(pairingsToRemember(Q, SKIP, o)).toEqual([{ kind: "name", text: "Kim Z", to: "kz", expect: MERGE_SKIP }]);
    expect(pairingsToRemember(Q, ALL, o)).toEqual([
      { kind: "code", text: "Call*", to: "call", expect: MERGE_SKIP },
      { kind: "name", text: "R.Mc", to: "rmc", expect: MERGE_SKIP },
      { kind: "name", text: "Kim Z", to: "kz", expect: MERGE_SKIP },
    ]);
  });
  it("a remembered pairing is named before a skip of the same text (readers take the pairing)", () => {
    expect(pairingsToRemember(Q, SKIP, { ...O, codeAliases: { call: ["CALL*"] }, skipTexts: { codes: ["CALL*"], names: [] } })[0]).toEqual({ kind: "code", text: "Call*", to: MERGE_SKIP, expect: "call" });
  });
});

describe("card #1011: two columns paired with one target", () => {
  const C: ReconcileInput = {
    unknownCodes: [], unknownNames: [], dateSheets: [],
    unmatched: [{ sheet: "JAN", col: 3, header: "First", reason: "unknown" }, { sheet: "JAN", col: 4, header: "Second", reason: "unknown" }, { sheet: "FEB", col: 3, header: "Third", reason: "unknown" }],
  };
  const aa = { kind: "staff", staffId: "aa" };
  const st = (columns: Record<string, unknown>): ReconcileState => ({ codes: {}, names: {}, columns, dateCols: {} });
  it("two rows of one sheet on the same person are both marked, not answered, and the footer says why", () => {
    const rows = reconcileRows(C, st({ First: aa, Second: aa, Third: { kind: "ignore" } }));
    expect(rows.map((r) => (r.kind === "column" ? [r.key, r.answered, r.conflict ?? null] : null))).toEqual([["First", false, "staff"], ["Second", false, "staff"], ["Third", true, null]]);
    expect(footerText(rows)).toBe("Two columns are paired with the same thing (marked above).");
    expect(conflictText("staff")).toBe("Another column of this file is paired with the same person: choose another for one of them.");
    expect(conflictText("column")).toBe("Another column of this file is paired with the same column: choose another for one of them.");
  });
  it("review #7115 W1: columns on different sheets may be paired with the same person", () => {
    const rows = reconcileRows(C, st({ First: aa, Second: { kind: "ignore" }, Third: aa }));
    expect(rowsLeft(rows)).toBe(0);
    expect(footerText(rows)).toBe("");
  });
  it("Don't import twice is no clash; another target clears it", () => {
    expect(rowsLeft(reconcileRows(C, st({ First: { kind: "ignore" }, Second: { kind: "ignore" }, Third: aa })))).toBe(0);
    expect(rowsLeft(reconcileRows(C, st({ First: aa, Second: { kind: "staff", staffId: "bb" }, Third: aa })))).toBe(0);
    const ded = reconcileRows(C, st({ First: { kind: "ded", shiftTypeId: "icu" }, Second: { kind: "ded", shiftTypeId: "icu" }, Third: aa }));
    expect(ded[0]).toMatchObject({ conflict: "column", answered: false });
  });
  it("the server's duplicate verdict holds while the sheet's choices are unchanged (it clashed with a header-matched column)", () => {
    const after: ReconcileInput = { ...C, unmatched: [...C.unmatched.map((u) => (u.header === "First" ? { ...u, reason: "duplicate" } : u)), { sheet: "JAN", col: 5, header: "AA", reason: "duplicate" }] };
    const sent = { First: aa, Second: { kind: "ignore" }, Third: { kind: "ignore" } };
    const q = { ...after, dupAt: duplicateVerdicts(after.unmatched, after.unmatched, sent) };
    const rows = reconcileRows(q, st(sent));
    expect(rows.find((r) => r.key === "First")).toMatchObject({ answered: false, conflict: "staff" });
    expect(footerText(rows)).toBe("Two columns are paired with the same thing (marked above).");
    // Changing that row's choice clears it.
    expect(reconcileRows(q, st({ ...sent, First: { kind: "ignore" } })).find((r) => r.key === "First")).toMatchObject({ answered: true });
  });
  it("review #7115 W2: fixing the OTHER column of that sheet clears the first one's verdict too", () => {
    const after: ReconcileInput = { ...C, unmatched: C.unmatched.map((u) => (u.sheet === "JAN" ? { ...u, reason: "duplicate" } : u)) };
    const sent = { First: aa, Second: aa, Third: { kind: "ignore" } };
    const q = { ...after, dupAt: duplicateVerdicts(after.unmatched, after.unmatched, sent) };
    expect(rowsLeft(reconcileRows(q, st(sent)))).toBe(2);
    const fixed = reconcileRows(q, st({ ...sent, Second: { kind: "staff", staffId: "bb" } }));
    expect(fixed.filter((r) => r.kind === "column").map((r) => r.answered)).toEqual([true, true, true]);
    // A change on ANOTHER sheet keeps it.
    expect(rowsLeft(reconcileRows(q, st({ ...sent, Third: aa })))).toBe(2);
  });
  it("review #7123 W: compare → fix → compare: kept rows' old duplicate reason is no fresh verdict", () => {
    // First compare: First and Second (JAN) both on AA, the server refuses both as duplicate.
    const first = C.unmatched.map((u) => (u.sheet === "JAN" ? { ...u, reason: "duplicate" } : u));
    // The fix: Second → BB. The second compare matches both, so the server no longer lists them;
    // the dialog keeps their rows (with their OLD reason) so the choices can still change.
    const fixed = { First: aa, Second: { kind: "staff", staffId: "bb" }, Third: { kind: "ignore" } };
    const fresh = first.filter((u) => u.sheet !== "JAN");
    const kept = [...fresh, ...first.filter((u) => u.sheet === "JAN")];
    expect(duplicateVerdicts(fresh, kept, fixed)).toEqual({});
    const q = { ...C, unmatched: kept, dupAt: duplicateVerdicts(fresh, kept, fixed) };
    expect(rowsLeft(reconcileRows(q, st(fixed)))).toBe(0);
    // A fresh duplicate is still keyed on every column row of its sheet, kept ones included.
    const again = [{ ...first[0] }];
    expect(Object.keys(duplicateVerdicts(again, kept, fixed))).toEqual(["First"]);
    expect(duplicateVerdicts(again, kept, fixed).First).toBe(sheetChoicesKey(kept, "First", fixed));
  });
  it("a clashing column is never remembered", () => {
    expect(pairingsToRemember(C, st({ First: aa, Second: aa, Third: { kind: "ignore" } }), O)).toEqual([]);
  });
});
