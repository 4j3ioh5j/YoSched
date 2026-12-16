import { describe, it, expect } from "vitest";
import { forgetChangedPairings, pairingsToRemember, reconcileRows } from "@/lib/merge-reconcile";

// Card #993 P3c-2, review #7143 W1: a pairing changed in the Pairings list while "Merge with a file"
// is open. This upload's own choice for that text (explicit beats remembered) and the review's copy
// of what is remembered are both stale: forget exactly those, keep every other choice.
const kept = () => ({
  unmatched: [
    { sheet: "Jan", col: 3, header: "Dr Baker", reason: "unknown" },
    { sheet: "Jan", col: 4, header: "Totals", reason: "unknown" },
    { sheet: "Jan", col: 5, header: "Kim", reason: "unknown" },
  ],
  unknownCodes: [{ text: "Days", normalized: "DAYS", cells: [] }, { text: "Eve", normalized: "EVE", cells: [] }],
  unknownNames: [{ text: "Visitor", normalized: "VISITOR", cells: [] }, { text: "Ann B", normalized: "ANN B", cells: [] }],
  hiddenNames: [{ text: "Twin", normalized: "TWIN", cells: [] }],
  codeAliases: { d: ["Days", "Bday"], e: ["EVE"] },
  staffAliases: { s1: ["dr  baker", "Twin"], s2: ["Kim"] },
  skipTexts: { codes: ["ZQ", "EVE"], names: ["VISITOR"] },
  headers: [],
  mayRemember: true,
});
const state = () => ({
  codes: { DAYS: "d", EVE: "x" },
  names: { VISITOR: "s9", "ANN B": "s3", TWIN: "s1" },
  columns: { "Dr Baker": { kind: "staff", staffId: "s1" }, Totals: { kind: "count", countId: "c1" }, Kim: { kind: "staff", staffId: "s2" } } as Record<string, unknown>,
});

describe("forgetChangedPairings (review #7143 W1)", () => {
  it("nothing changed: everything kept as it was", () => {
    const s = state();
    const k = kept();
    const r = forgetChangedPairings(s, k, []);
    expect(r).toEqual({ codes: s.codes, names: s.names, columns: s.columns, kept: k });
  });

  it("a changed code: this upload's choice and its question go, the remembered copies of that text go", () => {
    const r = forgetChangedPairings(state(), kept(), [{ kind: "code", normalized: "DAYS" }]);
    expect(r.codes).toEqual({ EVE: "x" });
    expect(r.kept!.unknownCodes.map((u) => u.normalized)).toEqual(["EVE"]);
    expect(r.kept!.codeAliases).toEqual({ d: ["Bday"], e: ["EVE"] });
    // Names and columns untouched.
    expect(r.names).toEqual(state().names);
    expect(r.columns).toEqual(state().columns);
    expect(r.kept!.unknownNames).toEqual(kept().unknownNames);
  });

  it("a code remembered as Don't import changed: it leaves the skip list too", () => {
    const r = forgetChangedPairings(state(), kept(), [{ kind: "code", normalized: "EVE" }]);
    expect(r.codes).toEqual({ DAYS: "d" });
    expect(r.kept!.skipTexts).toEqual({ codes: ["ZQ"], names: ["VISITOR"] });
    expect(r.kept!.codeAliases).toEqual({ d: ["Days", "Bday"], e: [] });
  });

  it("a changed name: its choice, shown and hidden question, alias and skip go; a staff column of that header goes, other columns stay", () => {
    const r = forgetChangedPairings(state(), kept(), [{ kind: "name", normalized: "VISITOR" }, { kind: "name", normalized: "TWIN" }, { kind: "name", normalized: "DR BAKER" }]);
    expect(r.names).toEqual({ "ANN B": "s3" });
    expect(r.kept!.unknownNames.map((u) => u.normalized)).toEqual(["ANN B"]);
    expect(r.kept!.hiddenNames).toEqual([]);
    expect(r.kept!.staffAliases).toEqual({ s1: [], s2: ["Kim"] });
    expect(r.kept!.skipTexts).toEqual({ codes: ["ZQ", "EVE"], names: [] });
    // "Dr Baker" (any case or spacing) was a column paired with a person: forgotten and no longer asked.
    expect(r.columns).toEqual({ Totals: { kind: "count", countId: "c1" }, Kim: { kind: "staff", staffId: "s2" } });
    expect(r.kept!.unmatched.map((u) => u.header)).toEqual(["Totals", "Kim"]);
    expect(r.codes).toEqual(state().codes);
  });

  it("a column paired with something other than a person keeps its choice and its row", () => {
    const r = forgetChangedPairings(state(), kept(), [{ kind: "name", normalized: "TOTALS" }]);
    expect(r.columns).toEqual(state().columns);
    expect(r.kept!.unmatched.map((u) => u.header)).toEqual(["Dr Baker", "Totals", "Kim"]);
  });

  it("no review kept yet: only the choices are forgotten", () => {
    const r = forgetChangedPairings(state(), null, [{ kind: "code", normalized: "DAYS" }]);
    expect(r.kept).toBeNull();
    expect(r.codes).toEqual({ EVE: "x" });
  });

  it("an older server's review (no skip list, no aliases) is handled", () => {
    const k = { ...kept(), skipTexts: undefined, codeAliases: undefined, staffAliases: undefined, hiddenNames: undefined };
    const r = forgetChangedPairings(state(), k, [{ kind: "name", normalized: "VISITOR" }]);
    expect(r.kept!.skipTexts).toBeUndefined();
    expect(r.kept!.staffAliases).toBeUndefined();
    expect(r.kept!.hiddenNames).toBeUndefined();
  });

  it("afterwards no row waits for the forgotten text and nothing re-remembers it (the removed-pairing case)", () => {
    // "Days" was paired to d by this upload and remembered; the list then removed it.
    const r = forgetChangedPairings(state(), kept(), [{ kind: "code", normalized: "DAYS" }]);
    const s = { codes: r.codes, names: r.names, columns: r.columns, dateCols: {} };
    const q = { unknownCodes: r.kept!.unknownCodes, unknownNames: r.kept!.unknownNames, unmatched: r.kept!.unmatched, dateSheets: [] };
    expect(reconcileRows(q, s).some((row) => row.key === "DAYS")).toBe(false);
    const again = pairingsToRemember(q, s, { mayRemember: true, headers: [], codeAliases: r.kept!.codeAliases, staffAliases: r.kept!.staffAliases, skipTexts: r.kept!.skipTexts });
    expect(again.some((p) => p.text === "Days")).toBe(false);
  });
});
