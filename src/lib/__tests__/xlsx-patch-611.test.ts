import { describe, it, expect } from "vitest";
import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";
import { patchXlsx, colLetters } from "../xlsx-patch";

// Card #611 slice 6b-2a: the merged file in the upload's own layout. Only the target cells of the
// target sheets change, edited in the worksheet XML; every other part keeps its exact bytes (a
// library load/save drops what it does not model: review #3645). Formulas, formula ranges,
// protected sheets, merged followers and XML the patcher does not understand are refused.

const WORKBOOK = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="JAN 2026" sheetId="1" r:id="rId1"/><sheet name="Notes &amp; totals" sheetId="2" r:id="rId2"/></sheets><definedNames><definedName name="Rate">0.15</definedName></definedNames></workbook>`;
const RELS = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet2.xml"/><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="/xl/worksheets/sheet1.xml"/></Relationships>`;
const sheet = (data: string, extra = "") => `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><dimension ref="A1:D5"/><sheetData>${data}</sheetData>${extra}</worksheet>`;
const SHEET1 = sheet(
  `<row r="1" spans="1:4"><c r="A1" t="s"><v>0</v></c></row>` +
  `<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2" s="3" t="s"><v>2</v></c><c r="D2" t="s"><v>3</v></c></row>` +
  `<row r="3"><c r="A3"><v>46024</v></c><c r="B3" s="3" t="s"><v>4</v></c></row>` +
  `<row r="5"><c r="A5"><v>46026</v></c></row>`,
  `<mergeCells count="1"><mergeCell ref="A1:D1"/></mergeCells>`,
);
const SHEET2 = sheet(`<row r="1"><c r="A1"><f>Rate*100</f><v>15</v></c></row>`);
function book(sheet1 = SHEET1, sheet2 = SHEET2) {
  return zipSync({
    "[Content_Types].xml": strToU8(`<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"/>`),
    "xl/workbook.xml": strToU8(WORKBOOK),
    "xl/_rels/workbook.xml.rels": strToU8(RELS),
    "xl/worksheets/sheet1.xml": strToU8(sheet1),
    "xl/worksheets/sheet2.xml": strToU8(sheet2),
    "xl/sharedStrings.xml": strToU8(`<sst count="5"><si><t>T</t></si><si><t>DATE</t></si><si><t>AA</t></si><si><t>X</t></si><si><t>OR</t></si></sst>`),
  });
}
const ok = (r: ReturnType<typeof patchXlsx>) => { if (!r.ok) throw new Error(r.error); return unzipSync(r.bytes); };
const text = (v: string) => ({ kind: "text" as const, text: v });

describe("colLetters", () => {
  it("A, Z, AA, AZ, BA", () => {
    expect([0, 25, 26, 51, 52].map(colLetters)).toEqual(["A", "Z", "AA", "AZ", "BA"]);
  });
});

describe("patchXlsx", () => {
  it("writes only the target cells; every other part keeps its exact bytes (the defined constant and the formula that uses it included)", () => {
    const before = unzipSync(book());
    const after = ok(patchXlsx(book(), [{ sheet: "JAN 2026", ref: "B3", value: text("CALL") }]));
    expect(Object.keys(after)).toEqual(Object.keys(before));
    for (const name of Object.keys(before)) if (name !== "xl/worksheets/sheet1.xml") expect(after[name], name).toEqual(before[name]);
    const s1 = strFromU8(after["xl/worksheets/sheet1.xml"]);
    expect(s1).toContain(`<c r="B3" s="3" t="inlineStr"><is><t xml:space="preserve">CALL</t></is></c>`);
    expect(s1).toContain(`<c r="B2" s="3" t="s"><v>2</v></c>`); // untouched cells are untouched
    expect(strFromU8(after["xl/workbook.xml"])).toContain(`<definedName name="Rate">0.15</definedName>`);
    expect(strFromU8(after["xl/worksheets/sheet2.xml"])).toContain(`<f>Rate*100</f>`);
  });
  it("a missing cell is inserted in column order; a missing row in row order", () => {
    const s1 = strFromU8(ok(patchXlsx(book(), [
      { sheet: "JAN 2026", ref: "C2", value: text("OR") },
      { sheet: "JAN 2026", ref: "B4", value: text("X") },
    ]))["xl/worksheets/sheet1.xml"]);
    expect(s1).toMatch(/<c r="B2"[^>]*>.*<\/c><c r="C2" t="inlineStr">.*<\/c><c r="D2"/);
    expect(s1).toMatch(/<row r="3">.*<\/row><row r="4"><c r="B4" t="inlineStr">.*<\/c><\/row><row r="5">/);
  });
  it("cleared to empty keeps the cell's style; numbers are numbers; text is escaped", () => {
    const s1 = strFromU8(ok(patchXlsx(book(), [
      { sheet: "JAN 2026", ref: "B3", value: { kind: "empty" } },
      { sheet: "JAN 2026", ref: "D2", value: { kind: "number", n: 3 } },
      { sheet: "JAN 2026", ref: "B2", value: text(`A&B <"x">`) },
    ]))["xl/worksheets/sheet1.xml"]);
    expect(s1).toContain(`<c r="B3" s="3"/>`);
    expect(s1).toContain(`<c r="D2"><v>3</v></c>`);
    expect(s1).toContain(`A&amp;B &lt;&quot;x&quot;&gt;`);
  });
  it("the sheet name is matched after XML unescaping, and the rels Target may be absolute", () => {
    ok(patchXlsx(book(), [{ sheet: "Notes & totals", ref: "B1", value: text("x") }]));
  });
  it.each([
    ["a formula in the target cell", SHEET1.replace(`<c r="B3" s="3" t="s"><v>4</v></c>`, `<c r="B3"><f>1+1</f><v>2</v></c>`), "B3"],
    ["a follower inside an array formula's range (only a cached value there)", SHEET1.replace(`<c r="B2" s="3" t="s"><v>2</v></c>`, `<c r="B2"><f t="array" ref="B2:B3">X</f><v>1</v></c>`), "B3"],
    ["a protected sheet", SHEET1.replace(`</sheetData>`, `</sheetData><sheetProtection sheet='1' objects="1"/>`), "B3"],
    ["a merged cell's follower", SHEET1, "B1"],
    ["CDATA inside the sheet data", SHEET1.replace(`<row r="5">`, `<row r="5"><![CDATA[x]]>`), "B3"],
    ["a comment inside the sheet data", SHEET1.replace(`<row r="5">`, `<!-- x --><row r="5">`), "B3"],
    ["an array range written with $ (review #3650)", SHEET1.replace(`<c r="B2" s="3" t="s"><v>2</v></c>`, `<c r="B2"><f t="array" ref="$B$2:$B$3">X</f><v>1</v></c>`), "B3"],
    ["protection written as a character reference (review #3650)", SHEET1.replace(`</sheetData>`, `</sheetData><sheetProtection sheet="&#49;"/>`), "B3"],
  ])("refuses %s, naming the sheet and cell, and writes nothing", (_w, s1, ref) => {
    const r = patchXlsx(book(s1), [{ sheet: "JAN 2026", ref, value: text("OR") }]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/JAN 2026/);
  });
  it("a merged range's top-left cell can be written", () => {
    ok(patchXlsx(book(), [{ sheet: "JAN 2026", ref: "A1", value: text("Title") }]));
  });
  it("an unknown sheet is refused", () => {
    expect(patchXlsx(book(), [{ sheet: "FEB 2026", ref: "A1", value: text("x") }]).ok).toBe(false);
  });
});
