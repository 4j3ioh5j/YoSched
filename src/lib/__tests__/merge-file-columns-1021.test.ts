import { describe, it, expect } from "vitest";
import { dateKeyOf, effectiveColumns, memoryOf, resolveDateCols, FILE_HEADER_MAX, type StoredColumn } from "../merge-file-columns";
import type { SheetHeaders } from "../merge-file-match";
import { notKeptWhy, pairingsToRemember, reconcileQ, reconcileRows, type ReconcileState } from "../merge-reconcile";
import { needsAnswer } from "../merge-show-now";

// Card #1021: a named file remembers its column answers and its date column. Per header: this
// upload > the file's memory > a matching saved layout. A remembered answer whose target is gone is
// skipped alone. The date column is its header plus which date column with that header it is.

const T = { staffIds: ["s1", "s2"], dedIds: ["icu"], aggIds: ["other"], countIds: ["n1"] };
const col = (normalized: string, target: unknown): StoredColumn => ({ role: "column", normalized, target });
const date = (normalized: string, nth: number): StoredColumn => ({ role: "date", normalized, target: { nth } });
const sheet = (name: string, headers: string[], dateCols: number[]): SheetHeaders => ({ sheet: name, headerRow: 0, headers, dateCols });

describe("effectiveColumns", () => {
  it("per header: upload > file memory > layout; other headers keep their own source", () => {
    const layout = { "ICU COL": { kind: "ignore" as const }, NOTE: { kind: "ignore" as const }, CARD: { kind: "agg" as const, aggId: "other" } };
    const stored = [col("ICU COL", { kind: "ded", shiftTypeId: "icu" }), col("CARD", { kind: "count", countId: "n1" })];
    const upload = { CARD: { kind: "ignore" as const } };
    expect(effectiveColumns(layout, stored, upload, T)).toEqual({
      "ICU COL": { kind: "ded", shiftTypeId: "icu" }, // file memory beats the layout (review #7281 W2)
      NOTE: { kind: "ignore" }, // only the layout says it
      CARD: { kind: "ignore" }, // the upload beats both
    });
  });
  it("a person column remembered for the file beats a layout sending the same header elsewhere", () => {
    expect(effectiveColumns({ ZED: { kind: "ignore" } }, [col("ZED", { kind: "staff", staffId: "s2" })], null, T)).toEqual({ ZED: { kind: "staff", staffId: "s2" } });
  });
  it("a remembered answer whose target is gone is skipped alone (review #7281 N)", () => {
    const stored = [col("ICU COL", { kind: "ded", shiftTypeId: "deleted" }), col("CARD", { kind: "count", countId: "n1" }), col("X", { kind: "bogus" }), col("Y", null)];
    expect(effectiveColumns(null, stored, null, T)).toEqual({ CARD: { kind: "count", countId: "n1" } });
    // Behind it, the layout's answer for that header still applies.
    expect(effectiveColumns({ "ICU COL": { kind: "ignore" } }, stored, null, T)).toEqual({ "ICU COL": { kind: "ignore" }, CARD: { kind: "count", countId: "n1" } });
  });
  it("date rows are not column answers; nothing at all is null (as before: no layout)", () => {
    expect(effectiveColumns(null, [date("DATE", 1)], null, T)).toBeNull();
    expect(effectiveColumns(null, [], null, T)).toBeNull();
    expect(effectiveColumns({}, [], null, T)).toEqual({});
  });
});

describe("date column memory", () => {
  const two = sheet("JAN 2027", ["DATE", "DAY", "AB", "DATE"], [0, 3]);
  it("tells two date columns with one header apart by their order", () => {
    expect(dateKeyOf(two, 0)).toEqual({ normalized: "DATE", nth: 0 });
    expect(dateKeyOf(two, 3)).toEqual({ normalized: "DATE", nth: 1 });
    expect(dateKeyOf(two, 2)).toBeNull();
  });
  it("resolves a sheet with two date columns from the file's memory, on every sheet of the upload", () => {
    const feb = sheet("FEB 2027", ["DATE", "AB", "CD", "DATE"], [0, 3]);
    expect(resolveDateCols([two, feb], [date("DATE", 1)])).toEqual({ "JAN 2027": 3, "FEB 2027": 3 });
  });
  it("the upload's own choice wins; one date column, no memory, or no match resolve nothing", () => {
    expect(resolveDateCols([two], [date("DATE", 1)], { "JAN 2027": 0 })).toEqual({});
    // An upload choice that is not one of the sheet's date columns is no choice.
    expect(resolveDateCols([two], [date("DATE", 1)], { "JAN 2027": 2 })).toEqual({ "JAN 2027": 3 });
    expect(resolveDateCols([sheet("S", ["DATE", "AB"], [0])], [date("DATE", 0)])).toEqual({});
    expect(resolveDateCols([two], [])).toEqual({});
    expect(resolveDateCols([two], [date("DATE", 2)])).toEqual({});
    expect(resolveDateCols([two], [{ role: "date", normalized: "DATE", target: { nth: "1" } }])).toEqual({});
  });
  it("two remembered headers that both match a sheet resolve nothing (it is asked)", () => {
    const mixed = sheet("S", ["DATE", "FECHA"], [0, 1]);
    expect(resolveDateCols([mixed], [date("DATE", 0), date("FECHA", 0)])).toEqual({});
    expect(resolveDateCols([mixed], [date("FECHA", 0)])).toEqual({ S: 1 });
  });
});

describe("memoryOf (what a Show remembers)", () => {
  const found = [sheet("JAN", ["DATE", "AB", "DATE"], [0, 2]), sheet("FEB", ["DATE", "AB", "DATE"], [0, 2])];
  it("every answered column with a live target, under its header as written, plus an agreed date choice", () => {
    const raw = { " Icu  col ": {}, ZED: {}, Gone: {} };
    const parsed = { "ICU COL": { kind: "ded" as const, shiftTypeId: "icu" }, ZED: { kind: "staff" as const, staffId: "s2" } };
    expect(memoryOf(raw, parsed, found, { JAN: 2, FEB: 2 })).toEqual({
      columns: [{ header: "Icu col", normalized: "ICU COL", target: { kind: "ded", shiftTypeId: "icu" } }, { header: "ZED", normalized: "ZED", target: { kind: "staff", staffId: "s2" } }],
      date: { normalized: "DATE", nth: 1, header: "DATE" },
    });
  });
  it("sheets that chose differently remember no date; no choice remembers none", () => {
    expect(memoryOf(undefined, null, found, { JAN: 2, FEB: 0 }).date).toBeNull();
    expect(memoryOf(undefined, null, found, undefined)).toEqual({ columns: [], date: null });
    expect(memoryOf(undefined, null, found, { JAN: 1 }).date).toBeNull(); // not a date column
  });
  it("card #1022 W1: a sheet with two date columns and no choice means no agreement (no date remembered)", () => {
    // Before: JAN's choice alone was remembered while FEB (no choice here) was not checked.
    expect(memoryOf(undefined, null, found, { JAN: 2 }).date).toBeNull();
    expect(memoryOf(undefined, null, found, { JAN: 2, FEB: 2 }).date).toEqual({ normalized: "DATE", nth: 1, header: "DATE" });
    // A sheet with one date column (or no header row) takes no part.
    const one = [found[0], sheet("MAR", ["DATE", "AB"], [0]), { ...sheet("NOTES", ["x"], []), headerRow: -1 }];
    expect(memoryOf(undefined, null, one, { JAN: 0 }).date).toEqual({ normalized: "DATE", nth: 0, header: "DATE" });
  });
  it("a header longer than the limit is not remembered", () => {
    const long = "H".repeat(FILE_HEADER_MAX + 1);
    expect(memoryOf({ [long]: {} }, { [long]: { kind: "ignore" } }, [], undefined).columns).toEqual([]);
  });
});

describe("the dialog with a server that remembers columns", () => {
  const kept = {
    unmatched: [{ sheet: "JAN", col: 3, header: "ICU COL", reason: "unknown" }, { sheet: "JAN", col: 4, header: "ZED", reason: "unknown" }, { sheet: "JAN", col: 5, header: "NOTE", reason: "unknown" }],
    headers: [{ sheet: "JAN", headers: ["DATE", "AB", "DATE", "ICU COL", "ZED", "NOTE"], dateCols: [0, 2] }],
  };
  const s: ReconcileState = { codes: {}, names: {}, columns: { "ICU COL": { kind: "ded", shiftTypeId: "icu" }, ZED: { kind: "staff", staffId: "s2" }, NOTE: { kind: "ignore" } }, dateCols: { JAN: 2 } };
  const rows = reconcileRows(reconcileQ(kept), s);
  const o = { mayRemember: true, headers: kept.headers };
  it("no 'This merge only' on a column answer or Don't import when the server remembers columns", () => {
    expect(rows.filter((r) => r.kind === "column").map((r) => notKeptWhy(r, s, { ...o, remembersColumns: true }))).toEqual([null, null, null]);
  });
  it("an older server (no remembersColumns) still gets the old notes; no permission is still 'This merge only'", () => {
    expect(rows.filter((r) => r.kind === "column").map((r) => notKeptWhy(r, s, o))).toEqual(["not-person", null, "skip"]);
    expect(rows.filter((r) => r.kind === "column").map((r) => notKeptWhy(r, s, { ...o, mayRemember: false, remembersColumns: true }))).toEqual(["no-permission", "no-permission", "no-permission"]);
  });
  it("only a column paired with a person becomes a remembered name; the others are the file's", () => {
    const p = pairingsToRemember(reconcileQ(kept), s, { ...o, remembersColumns: true, codeAliases: {}, staffAliases: {} });
    expect(p).toEqual([{ kind: "name", text: "ZED", to: "s2", expect: null }]);
  });
  it("a sheet whose date column the server took from memory is not asked, and Show needs no answer for it (W1)", () => {
    expect(reconcileQ(kept).dateSheets).toEqual([{ sheet: "JAN", headers: kept.headers[0].headers, dateCols: [0, 2] }]);
    expect(reconcileQ({ ...kept, resolvedDateCols: { JAN: 2 } }).dateSheets).toEqual([]);
    const rv = { headers: kept.headers, unmatched: [] };
    expect(needsAnswer(rv, { codes: {}, names: {}, dateCols: {} }).dateColumns).toBe(1);
    expect(needsAnswer({ ...rv, resolvedDateCols: { JAN: 2 } }, { codes: {}, names: {}, dateCols: {} }).dateColumns).toBe(0);
    // The user's own choice is read first; an invalid resolved value answers nothing.
    expect(needsAnswer({ ...rv, resolvedDateCols: { JAN: 1 } }, { codes: {}, names: {}, dateCols: {} }).dateColumns).toBe(1);
    expect(needsAnswer({ ...rv, resolvedDateCols: { JAN: 2 } }, { codes: {}, names: {}, dateCols: { JAN: 5 } }).dateColumns).toBe(1);
  });
});
