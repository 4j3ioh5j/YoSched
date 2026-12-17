import { describe, it, expect } from "vitest";
import { zipSync, unzipSync, strToU8, strFromU8 } from "fflate";
import ExcelJS from "exceljs";
import { writeStamp, readStamp, stampValue, STAMP_NAME } from "../xlsx-stamp";
import { readScheduleFile } from "../merge-file-read";

// Card #1030 S3: the export stamp is ONE custom document property ("YoSchedExport" = "v1:<id>").
// writeStamp adds, replaces or removes only it: other custom properties stay verbatim, other parts
// keep their bytes, XML it does not understand is refused. readStamp reads it back.

async function excelBook(): Promise<Uint8Array> {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet("JAN 2026");
  ws.getCell("A1").value = "DATE";
  ws.getCell("B1").value = "AA";
  return new Uint8Array(await wb.xlsx.writeBuffer());
}

// As Excel saves a SharePoint file: content type id and a sensitivity label, Excel's own prefix-free form.
const SP_CUSTOM = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="2" name="ContentTypeId"><vt:lpwstr>0x0101009A</vt:lpwstr></property><property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="5" name="MSIP_Label_x_Enabled"><vt:lpwstr>true</vt:lpwstr></property></Properties>`;
function withCustom(bytes: Uint8Array, custom = SP_CUSTOM, target = "docProps/custom.xml"): Uint8Array {
  const p = unzipSync(bytes);
  p[target] = strToU8(custom);
  p["[Content_Types].xml"] = strToU8(strFromU8(p["[Content_Types].xml"]).replace("</Types>", `<Override PartName="/${target}" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/></Types>`));
  p["_rels/.rels"] = strToU8(strFromU8(p["_rels/.rels"]).replace("</Relationships>", `<Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties" Target="${target}"/></Relationships>`));
  return zipSync(p);
}
const ok = (r: ReturnType<typeof writeStamp>) => { if (!r.ok) throw new Error(r.error); return r.bytes; };
const S1 = stampValue("exp_1");

describe("writeStamp / readStamp", () => {
  it("adds the property to a workbook without custom properties: one Override, one Relationship, other parts byte-identical", async () => {
    const before = await excelBook();
    const out = ok(writeStamp(before, S1));
    const a = unzipSync(before);
    const b = unzipSync(out);
    for (const name of Object.keys(a)) {
      if (name === "[Content_Types].xml" || name === "_rels/.rels") continue;
      expect(b[name], name).toEqual(a[name]);
    }
    expect(Object.keys(b).filter((n) => !(n in a))).toEqual(["docProps/custom.xml"]);
    const ct = strFromU8(b["[Content_Types].xml"]);
    expect(ct.match(/custom-properties\+xml/g)).toHaveLength(1);
    expect(ct.replace(/<Override PartName="\/docProps\/custom\.xml"[^>]*\/>/, "")).toBe(strFromU8(a["[Content_Types].xml"]));
    const rels = strFromU8(b["_rels/.rels"]);
    expect(rels.match(/relationships\/custom-properties/g)).toHaveLength(1);
    expect(readStamp(out)).toEqual({ exportId: "exp_1" });
    // exceljs (the import reader) still loads it.
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(out as unknown as ArrayBuffer);
    expect(wb.getWorksheet("JAN 2026")?.getCell("B1").value).toBe("AA");
  });

  it("keeps every other custom property verbatim and takes the next pid", async () => {
    const before = withCustom(await excelBook());
    const out = ok(writeStamp(before, S1));
    const custom = strFromU8(unzipSync(out)["docProps/custom.xml"]);
    expect(custom).toContain(`pid="2" name="ContentTypeId"><vt:lpwstr>0x0101009A</vt:lpwstr></property>`);
    expect(custom).toContain(`pid="5" name="MSIP_Label_x_Enabled"><vt:lpwstr>true</vt:lpwstr></property>`);
    expect(custom).toContain(`pid="6" name="${STAMP_NAME}"><vt:lpwstr>v1:exp_1</vt:lpwstr>`);
    expect(custom.replace(/<property [^>]*name="YoSchedExport">.*?<\/property>/, "")).toBe(SP_CUSTOM);
    // Content types and rels are left alone (they already name the part).
    expect(unzipSync(out)["_rels/.rels"]).toEqual(unzipSync(before)["_rels/.rels"]);
    expect(unzipSync(out)["[Content_Types].xml"]).toEqual(unzipSync(before)["[Content_Types].xml"]);
    expect(readStamp(out)).toEqual({ exportId: "exp_1" });
  });

  it("replaces an inherited stamp (never two) and removes it with null", async () => {
    const first = ok(writeStamp(withCustom(await excelBook()), S1));
    const second = ok(writeStamp(first, stampValue("exp_2")));
    expect(readStamp(second)).toEqual({ exportId: "exp_2" });
    expect(strFromU8(unzipSync(second)["docProps/custom.xml"]).match(/YoSchedExport/g)).toHaveLength(1);
    const gone = ok(writeStamp(second, null));
    expect(readStamp(gone)).toBeNull();
    expect(strFromU8(unzipSync(gone)["docProps/custom.xml"])).toBe(SP_CUSTOM);
  });

  it("removing from a file without a stamp returns the same bytes", async () => {
    const b = await excelBook();
    expect(ok(writeStamp(b, null))).toBe(b);
    const c = withCustom(b);
    expect(ok(writeStamp(c, null))).toBe(c);
  });

  it("finds the part through the package rels, not by path", async () => {
    const before = withCustom(await excelBook(), SP_CUSTOM, "docProps/other.xml");
    const out = ok(writeStamp(before, S1));
    expect(Object.keys(unzipSync(out))).not.toContain("docProps/custom.xml");
    expect(strFromU8(unzipSync(out)["docProps/other.xml"])).toContain("v1:exp_1");
    expect(readStamp(out)).toEqual({ exportId: "exp_1" });
  });

  it("refuses what it does not understand, before writing", async () => {
    const b = await excelBook();
    const twice = SP_CUSTOM.replace("</Properties>", `<property fmtid="x" pid="7" name="YoSchedExport"><vt:lpwstr>v1:a</vt:lpwstr></property><property fmtid="x" pid="8" name="YoSchedExport"><vt:lpwstr>v1:b</vt:lpwstr></property></Properties>`);
    expect(writeStamp(withCustom(b, twice), S1)).toMatchObject({ ok: false, error: expect.stringMatching(/two YoSched stamps/) });
    expect(readStamp(withCustom(b, twice))).toBe("unreadable");
    const cdata = SP_CUSTOM.replace("0x0101009A", "<![CDATA[x]]>");
    expect(writeStamp(withCustom(b, cdata), S1)).toMatchObject({ ok: false });
    const p = unzipSync(withCustom(b));
    delete p["docProps/custom.xml"];
    expect(writeStamp(zipSync(p), S1)).toMatchObject({ ok: false, error: expect.stringMatching(/missing/) });
    expect(writeStamp(strToU8("not a zip"), S1)).toMatchObject({ ok: false });
    expect(() => stampValue("bad id!")).toThrow();
  });

  it("reads a garbage or foreign value as unreadable, and no property as none", async () => {
    const b = await excelBook();
    const bad = SP_CUSTOM.replace("</Properties>", `<property fmtid="x" pid="9" name="YoSchedExport"><vt:lpwstr>v9:zzz</vt:lpwstr></property></Properties>`);
    expect(readStamp(withCustom(b, bad))).toBe("unreadable");
    const num = SP_CUSTOM.replace("</Properties>", `<property fmtid="x" pid="9" name="YoSchedExport"><vt:i4>5</vt:i4></property></Properties>`);
    expect(readStamp(withCustom(b, num))).toBe("unreadable");
    expect(readStamp(withCustom(b))).toBeNull();
    expect(readStamp(b)).toBeNull();
  });

  it("an oversized custom part is not read: unreadable", async () => {
    const big = SP_CUSTOM.replace("0x0101009A", "x".repeat(300 * 1024));
    expect(readStamp(withCustom(await excelBook(), big))).toBe("unreadable");
  });

  it("the import reader returns the stamp with the sheets (CSV has none)", async () => {
    const out = ok(writeStamp(await excelBook(), S1));
    const limits = { maxBytes: 5e6, maxUnzippedBytes: 5e7, maxSheets: 10, maxRows: 1000, maxCells: 100000 };
    const r = await readScheduleFile("f.xlsx", out, limits);
    expect(r).toMatchObject({ ok: true, kind: "xlsx", stamp: { exportId: "exp_1" } });
    const plain = await readScheduleFile("f.xlsx", await excelBook(), limits);
    expect(plain).toMatchObject({ ok: true, stamp: null });
    const csv = await readScheduleFile("f.csv", strToU8("DATE,AA\n"), limits);
    expect(csv.ok && "stamp" in csv ? csv.stamp : null).toBeNull();
  });
});

// Review #7436 W1 + W2: a relationship target written another legal way names the same part, and a
// character reference outside Unicode makes a stamp unreadable instead of throwing.
describe("relationship targets and character references (review #7436)", () => {
  const stampedCustom = (v: string) => SP_CUSTOM.replace("</Properties>", `<property fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}" pid="9" name="YoSchedExport"><vt:lpwstr>${v}</vt:lpwstr></property></Properties>`);
  function withTarget(bytes: Uint8Array, custom: string, relTarget: string): Uint8Array {
    const p = unzipSync(bytes);
    p["docProps/custom.xml"] = strToU8(custom);
    p["[Content_Types].xml"] = strToU8(strFromU8(p["[Content_Types].xml"]).replace("</Types>", `<Override PartName="/docProps/custom.xml" ContentType="application/vnd.openxmlformats-officedocument.custom-properties+xml"/></Types>`));
    p["_rels/.rels"] = strToU8(strFromU8(p["_rels/.rels"]).replace("</Relationships>", `<Relationship Id="rId99" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties" Target="${relTarget}"/></Relationships>`));
    return zipSync(p);
  }
  for (const target of ["./docProps/custom.xml", "/docProps/custom.xml", "docProps/../docProps/custom.xml", "docProps/%63ustom.xml"]) {
    it(`"${target}" is read, replaced and removed like docProps/custom.xml`, async () => {
      const inherited = withTarget(await excelBook(), stampedCustom("v1:old_1"), target);
      expect(readStamp(inherited)).toEqual({ exportId: "old_1" });
      const next = ok(writeStamp(inherited, stampValue("new_1")));
      expect(readStamp(next)).toEqual({ exportId: "new_1" });
      expect(strFromU8(unzipSync(next)["docProps/custom.xml"])).not.toContain("old_1");
      const gone = ok(writeStamp(inherited, null));
      expect(readStamp(gone)).toBeNull();
      expect(strFromU8(unzipSync(gone)["docProps/custom.xml"])).toContain('name="ContentTypeId"');
    });
  }
  it("a target leaving the package is refused (unreadable; never stamped over)", async () => {
    const out = withTarget(await excelBook(), stampedCustom("v1:old_1"), "../custom.xml");
    expect(readStamp(out)).toBe("unreadable");
    expect(writeStamp(out, stampValue("new_1")).ok).toBe(false);
  });
  it("a character reference outside Unicode: unreadable, and writeStamp refuses instead of throwing", async () => {
    for (const ref of ["&#999999999;", "&#x110000;", "&#0;"]) {
      const out = withTarget(await excelBook(), stampedCustom(`v1:a${ref}`), "docProps/custom.xml");
      expect(readStamp(out)).toBe("unreadable");
      expect(writeStamp(out, stampValue("new_1"))).toMatchObject({ ok: false });
      expect(writeStamp(out, null)).toMatchObject({ ok: false });
    }
  });
});
