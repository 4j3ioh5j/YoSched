import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keepPickedNames } from "../merge-dialog-text";

// Card #641 (review #3786 follow-up): a name picked in the merge window keeps its picker when the
// "Ask about names in list columns" setting is turned off and on again. While the server does not
// ask about it, the picked row is set aside (the pick still applies); when the server asks again,
// it comes back so the pick can still be changed.

const u = (normalized: string) => ({ text: normalized, normalized, cells: [{ sheet: "JAN 2027", row: 2, col: 2 }] });
const names = { CWR: "cw", ZZ: "nh" };

describe("keepPickedNames", () => {
  it("on, off, on: the picked list name is set aside, then shown again", () => {
    // 1. Asked: the server lists CWR; the owner picks it.
    let k = keepPickedNames({ shown: [], hidden: [] }, {}, { unknownNames: [u("CWR")], pickedNames: [] });
    expect(k.shown.map((x) => x.normalized)).toEqual(["CWR"]);
    // 2. Setting off: the server reads CWR through the pick but no longer asks about it.
    k = keepPickedNames(k, names, { unknownNames: [], pickedNames: [] });
    expect(k.shown).toEqual([]);
    expect(k.hidden.map((x) => x.normalized)).toEqual(["CWR"]);
    // 3. Setting on again: the server reads it through the pick and asks about it.
    k = keepPickedNames(k, names, { unknownNames: [], pickedNames: ["CWR"] });
    expect(k.shown.map((x) => x.normalized)).toEqual(["CWR"]);
    expect(k.hidden).toEqual([]);
  });
  it("a row the server asks about again replaces the set-aside copy", () => {
    const k = keepPickedNames({ shown: [], hidden: [u("CWR")] }, {}, { unknownNames: [u("CWR")], pickedNames: [] });
    expect(k.shown.map((x) => x.normalized)).toEqual(["CWR"]);
    expect(k.hidden).toEqual([]);
  });
  it("an unpicked name not asked any more is dropped, not set aside", () => {
    const k = keepPickedNames({ shown: [u("QQ")], hidden: [] }, names, { unknownNames: [], pickedNames: [] });
    expect(k).toEqual({ shown: [], hidden: [] });
  });
  it("an older server (no pickedNames) keeps every picked name shown", () => {
    const k = keepPickedNames({ shown: [u("CWR")], hidden: [u("ZZ")] }, names, { unknownNames: [] });
    expect(k.shown.map((x) => x.normalized)).toEqual(["CWR", "ZZ"]);
    expect(k.hidden).toEqual([]);
  });
  it("shown rows are sorted and never listed twice", () => {
    const k = keepPickedNames({ shown: [u("ZZ")], hidden: [u("CWR")] }, names, { unknownNames: [u("AB")], pickedNames: ["ZZ", "CWR"] });
    expect(k.shown.map((x) => x.normalized)).toEqual(["AB", "CWR", "ZZ"]);
  });
});

describe("the window (source pins)", () => {
  const src = readFileSync(join(__dirname, "..", "..", "app", "merge-file-dialog.tsx"), "utf8");
  it("keeps set-aside names with the picker, cleared with the file", () => {
    expect(src).toMatch(/keepPickedNames\(\{ shown: kept\?\.unknownNames \?\? \[\], hidden: kept\?\.hiddenNames \?\? \[\] \}, names, rv\)/);
    expect(src).toMatch(/unknownNames: shownNames\.shown, hiddenNames: shownNames\.hidden/);
    expect(src).toMatch(/setKept\(null\)/);
  });
});
