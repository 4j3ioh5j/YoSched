import { describe, it, expect } from "vitest";
import { forgetChangedPairings, pairingsToRemember, reconcileRows, rowsLeft } from "@/lib/merge-reconcile";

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

// Review #7150 W1: a name's pairing changed in the list resolves a "two columns on one person"
// collision the server reported. The rows that collision left (no choice, or a person) rest on the
// now-stale aliases: they must not keep Show disabled. The next compare re-asks what still holds.
describe("forgetChangedPairings: column rows left by a stale verdict (review #7150 W1)", () => {
  const dupKept = () => ({
    ...kept(),
    unmatched: [
      { sheet: "Jan", col: 3, header: "AA", reason: "duplicate" },
      { sheet: "Jan", col: 7, header: "Visitor", reason: "duplicate" },
      { sheet: "Jan", col: 8, header: "Totals", reason: "unknown" },
    ],
    dupAt: { AA: "k-aa", Visitor: "k-visitor" },
  });
  const rows = (r: ReturnType<typeof forgetChangedPairings<ReturnType<typeof dupKept>>>) =>
    reconcileRows(
      { unknownCodes: [], unknownNames: [], unmatched: r.kept!.unmatched, dateSheets: [], dupAt: r.kept!.dupAt },
      { codes: {}, names: {}, columns: r.columns, dateCols: {} },
    );

  it("AA and Visitor collided on one person, then Visitor's pairing moved: no row is left blocking Show", () => {
    const columns = { Totals: { kind: "count", countId: "c1" } } as Record<string, unknown>;
    const before = forgetChangedPairings({ codes: {}, names: {}, columns }, dupKept(), []);
    expect(rowsLeft(rows(before))).toBe(2);
    const r = forgetChangedPairings({ codes: {}, names: {}, columns }, dupKept(), [{ kind: "name", normalized: "VISITOR" }]);
    expect(r.kept!.unmatched.map((u) => u.header)).toEqual(["Totals"]);
    expect(r.kept!.dupAt).toEqual({});
    expect(rowsLeft(rows(r))).toBe(0);
    expect(r.columns).toEqual(columns);
  });

  it("a collided row paired with a person (not the changed name) keeps its choice; only the stale verdict goes", () => {
    const columns = { AA: { kind: "staff", staffId: "s1" } } as Record<string, unknown>;
    const r = forgetChangedPairings({ codes: {}, names: {}, columns }, dupKept(), [{ kind: "name", normalized: "VISITOR" }]);
    expect(r.columns).toEqual(columns);
    expect(r.kept!.unmatched.map((u) => u.header)).toEqual(["AA", "Totals"]);
    expect(r.kept!.dupAt).toEqual({});
    expect(rows(r).find((x) => x.key === "AA")).toMatchObject({ answered: true });
    expect(rows(r).find((x) => x.key === "AA")).not.toHaveProperty("conflict");
  });

  it("rows with a choice other than a person stay as they were, verdict included", () => {
    const columns = { AA: { kind: "ignore" }, Visitor: { kind: "count", countId: "c1" } } as Record<string, unknown>;
    const r = forgetChangedPairings({ codes: {}, names: {}, columns }, dupKept(), [{ kind: "name", normalized: "VISITOR" }]);
    expect(r.columns).toEqual(columns);
    expect(r.kept!.unmatched.map((u) => u.header)).toEqual(["AA", "Visitor", "Totals"]);
    expect(r.kept!.dupAt).toEqual({ AA: "k-aa", Visitor: "k-visitor" });
  });

  it("a code-only change leaves every column row and verdict alone", () => {
    const columns = { AA: { kind: "staff", staffId: "s1" } } as Record<string, unknown>;
    const r = forgetChangedPairings({ codes: {}, names: {}, columns }, dupKept(), [{ kind: "code", normalized: "DAYS" }]);
    expect(r.columns).toEqual(columns);
    expect(r.kept!.unmatched).toEqual(dupKept().unmatched);
    expect(r.kept!.dupAt).toEqual(dupKept().dupAt);
  });

  it("a header that is the changed name, with no choice and not a collision, goes too (the server reads it or asks again)", () => {
    const k = { ...dupKept(), unmatched: [{ sheet: "Jan", col: 2, header: "visitor ", reason: "unknown" }, ...dupKept().unmatched.slice(2)], dupAt: {} };
    const r = forgetChangedPairings({ codes: {}, names: {}, columns: {} }, k, [{ kind: "name", normalized: "VISITOR" }]);
    expect(r.kept!.unmatched.map((u) => u.header)).toEqual(["Totals"]);
  });

  it("a review without verdicts (older kept state) is handled", () => {
    const k = { ...dupKept(), dupAt: undefined };
    const r = forgetChangedPairings({ codes: {}, names: {}, columns: {} }, k, [{ kind: "name", normalized: "VISITOR" }]);
    expect(r.kept!.dupAt).toBeUndefined();
    expect(r.kept!.unmatched.map((u) => u.header)).toEqual(["Totals"]);
  });
});
