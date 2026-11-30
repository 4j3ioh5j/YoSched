import { describe, it, expect } from "vitest";
import { headerSignature, parseLayout, findLayout, parseAliases, LAYOUT_NAME_MAX, ALIAS_MAX, type LayoutTargets } from "@/lib/merge-layouts";

// Card #611 slice 3: saved column layouts (header → what it is) and the extra header names a
// person can be matched by. Ids only, never codes or initials, so a rename never re-points them.

const targets: LayoutTargets = { staffIds: ["s1", "s2"], dedIds: ["card"], aggIds: ["agg1"], countIds: ["cnt1"] };
const ok = (body: unknown) => {
  const r = parseLayout(body, targets);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

describe("headerSignature", () => {
  it("is the same whatever the column order, spacing or case", () => {
    expect(headerSignature(["DATE", "DAY", "AB", "CD"])).toBe(headerSignature([" cd", "ab ", "Day", "date"]));
  });
  it("differs when a column is added or removed; blanks and repeats don't count", () => {
    expect(headerSignature(["DATE", "AB"])).not.toBe(headerSignature(["DATE", "AB", "CD"]));
    expect(headerSignature(["DATE", "AB", "", "AB"])).toBe(headerSignature(["DATE", "AB"]));
  });
});

describe("parseLayout", () => {
  const body = {
    name: "MD schedule",
    headers: ["DATE", "DAY", "Dr A", "CARD"],
    columns: { "dr a": { kind: "staff", staffId: "s1" }, CARD: { kind: "ded", shiftTypeId: "card" }, Notes: { kind: "ignore" } },
    dateCol: 0,
    csvDelimiter: null,
    csvEncoding: null,
  };
  it("normalizes the header keys and the name; keeps the signature of the headers it was made from", () => {
    const v = ok({ ...body, name: "  MD schedule " });
    expect(v.name).toBe("MD schedule");
    expect(Object.keys(v.columns).sort()).toEqual(["CARD", "DR A", "NOTES"]);
    expect(v.headerSignature).toBe(headerSignature(body.headers));
  });
  it("keeps CSV overrides when they are ones the reader knows", () => {
    expect(ok({ ...body, csvDelimiter: ";", csvEncoding: "windows-1252" })).toMatchObject({ csvDelimiter: ";", csvEncoding: "windows-1252" });
  });
  it.each([
    ["no name", { name: "  " }],
    ["a long name", { name: "x".repeat(LAYOUT_NAME_MAX + 1) }],
    ["a target that does not exist", { columns: { X: { kind: "staff", staffId: "gone" } } }],
    ["an unknown kind", { columns: { X: { kind: "formula" } } }],
    ["one person on two columns", { columns: { A: { kind: "staff", staffId: "s1" }, B: { kind: "staff", staffId: "s1" } } }],
    ["one shift column on two columns", { columns: { A: { kind: "ded", shiftTypeId: "card" }, B: { kind: "ded", shiftTypeId: "card" } } }],
    ["two keys that normalize the same", { columns: { ab: { kind: "ignore" }, AB: { kind: "ignore" } } }],
    ["a negative date column", { dateCol: -1 }],
    ["an unknown delimiter", { csvDelimiter: "ab" }],
    ["an unknown encoding", { csvEncoding: "latin-9" }],
    ["no columns", { columns: {} }],
  ])("refuses %s", (_what, over) => {
    expect(parseLayout({ ...body, ...over }, targets).ok).toBe(false);
  });
  it("ignored columns may repeat", () => {
    expect(Object.keys(ok({ ...body, columns: { A: { kind: "ignore" }, B: { kind: "ignore" } } }).columns)).toHaveLength(2);
  });
});

describe("findLayout", () => {
  it("picks the saved layout made from the same headers, in any order", () => {
    const layouts = [
      { id: "l1", headerSignature: headerSignature(["DATE", "AB"]) },
      { id: "l2", headerSignature: headerSignature(["DATE", "AB", "CD"]) },
    ];
    expect(findLayout(layouts, ["cd", "AB", "Date"])?.id).toBe("l2");
    expect(findLayout(layouts, ["DATE", "EF"])).toBeNull();
  });
  it("two saved layouts with the same headers → none is picked (never guessed)", () => {
    const sig = headerSignature(["DATE", "AB"]);
    expect(findLayout([{ id: "l1", headerSignature: sig }, { id: "l2", headerSignature: sig }], ["DATE", "AB"])).toBeNull();
  });
});

describe("parseAliases (other names a person's column may carry)", () => {
  const people = [
    { id: "s1", initials: "AB", name: "Ann Baker", aliases: [] as string[] },
    { id: "s2", initials: "CD", name: "Cy Dunn", aliases: ["Dr Dunn"] },
  ];
  it("trims, drops blanks and repeats (in any case)", () => {
    expect(parseAliases("s1", [" Dr Baker ", "", "DR BAKER", "Annie"], people)).toEqual({ ok: true, value: ["Dr Baker", "Annie"] });
  });
  it.each([
    ["another person's initials", ["cd"]],
    ["another person's name", ["Cy  Dunn"]],
    ["another person's other name", ["dr dunn"]],
    ["a long name", ["x".repeat(ALIAS_MAX + 1)]],
    ["a list that is not text", [5]],
  ])("refuses %s", (_what, aliases) => {
    expect(parseAliases("s1", aliases as unknown[], people).ok).toBe(false);
  });
  it("the person's own initials or name are allowed (they already match)", () => {
    expect(parseAliases("s1", ["ab", "Ann Baker"], people).ok).toBe(true);
  });
  it("an unknown person is refused", () => {
    expect(parseAliases("gone", ["X"], people).ok).toBe(false);
  });
});
