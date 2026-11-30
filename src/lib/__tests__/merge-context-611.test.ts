import { describe, it, expect } from "vitest";
import { chooseLayout, staffWithAliases } from "../merge-context";
import { headerSignature } from "../merge-layouts";
import type { SheetHeaders } from "../merge-file-match";

// Card #611 slice 4: which saved layout a file gets (one layout per file, every schedule sheet
// must agree, a sheet the matcher skips included), and the staff list with other names joined.

const sheet = (name: string, headers: string[], headerRow = 1): SheetHeaders => ({ sheet: name, headerRow, headers, dateCols: headers.flatMap((h, i) => (h === "DATE" ? [i] : [])) });
const L = (id: string, headers: string[]) => ({ id, name: id, headerSignature: headerSignature(headers) });

describe("chooseLayout", () => {
  const H = ["DATE", "DAY", "Dr A", "CARD"];
  it("one saved layout made from these headers, on every sheet → used", () => {
    const r = chooseLayout([sheet("JAN", H), sheet("FEB", [...H].reverse())], [L("l1", H), L("l2", ["DATE", "X"])]);
    expect(r).toMatchObject({ layout: { id: "l1" }, why: "one" });
  });
  it("no saved layouts, or none made from these headers → none", () => {
    expect(chooseLayout([sheet("JAN", H)], [])).toMatchObject({ layout: null, why: "none-saved" });
    expect(chooseLayout([sheet("JAN", H)], [L("l2", ["DATE", "X"])])).toMatchObject({ layout: null, why: "no-match" });
  });
  it("two saved layouts with the same headers → none, never guessed", () => {
    expect(chooseLayout([sheet("JAN", H)], [L("l1", H), L("l2", H)])).toMatchObject({ layout: null, why: "two-match" });
  });
  it("sheets with different headers → none, and the sheets are named", () => {
    const r = chooseLayout([sheet("JAN", H), sheet("FEB", ["DATE", "DAY", "Dr B"])], [L("l1", H)]);
    expect(r).toMatchObject({ layout: null, why: "sheets-differ" });
    expect(r.sheets).toEqual(["JAN", "FEB"]);
  });
  it("a sheet the matcher will skip (two DATE columns) still counts", () => {
    const r = chooseLayout([sheet("JAN", H), sheet("FEB", ["DATE", "DAY", "DATE", "Dr B", "CARD"])], [L("l1", H)]);
    expect(r).toMatchObject({ layout: null, why: "sheets-differ", sheets: ["JAN", "FEB"] });
    // Its headers agree apart from the repeat: the layout applies, and its date column is still chosen per upload.
    expect(chooseLayout([sheet("JAN", H), sheet("FEB", ["DATE", "DAY", "DATE", "Dr A", "CARD"])], [L("l1", H)])).toMatchObject({ why: "one" });
  });
  it("a sheet with no date header at all (notes) is not a schedule sheet and does not count", () => {
    const r = chooseLayout([sheet("JAN", H), { sheet: "Notes", headerRow: -1, headers: [], dateCols: [] }], [L("l1", H)]);
    expect(r).toMatchObject({ layout: { id: "l1" }, why: "one" });
  });
  it("no schedule sheet → none", () => {
    expect(chooseLayout([{ sheet: "Notes", headerRow: -1, headers: [], dateCols: [] }], [L("l1", H)])).toMatchObject({ layout: null, why: "no-headers" });
  });
});

describe("staffWithAliases", () => {
  it("joins each person's other names; a name for someone no longer on staff is dropped", () => {
    const out = staffWithAliases(
      [{ id: "a", initials: "AB", name: "Ann Baker" }, { id: "b", initials: "CD", name: "Cy Dunn" }],
      [{ staffId: "a", alias: "Dr Baker" }, { staffId: "a", alias: "Annie" }, { staffId: "gone", alias: "Old" }],
    );
    expect(out).toEqual([
      { id: "a", initials: "AB", name: "Ann Baker", aliases: ["Dr Baker", "Annie"] },
      { id: "b", initials: "CD", name: "Cy Dunn", aliases: [] },
    ]);
  });
});
