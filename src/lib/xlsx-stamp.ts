/**
 * Card #1030 S3: the export stamp. One custom document property, as Excel itself writes one
 * (docProps/custom.xml; VBA: CustomDocumentProperties.Add …, msoPropertyTypeString):
 *   name "YoSchedExport", a vt:lpwstr value "v1:<export id>".
 * writeStamp adds, replaces or removes ONLY that property: every other custom property is kept
 * verbatim (SharePoint files carry content types and labels there), and every other zip part keeps
 * its exact bytes (a library round trip drops what it does not model: review #3645). XML it does
 * not understand is refused, so an export is never sent with a stamp it could not place.
 */
import { unzipSync, zipSync, strFromU8, strToU8, type Unzipped } from "fflate";

export const STAMP_NAME = "YoSchedExport";
const FMTID = "{D5CDD505-2E9C-101B-9397-08002B2CF9AE}";
const REL_TYPE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships/custom-properties";
const CT_CUSTOM = "application/vnd.openxmlformats-officedocument.custom-properties+xml";
const NS_CUSTOM = "http://schemas.openxmlformats.org/officeDocument/2006/custom-properties";
const NS_VT = "http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes";
/** The rels and custom parts are small; a larger one is not read (its stamp is "unreadable"). */
export const STAMP_PART_MAX = 256 * 1024;
const ID = /^[A-Za-z0-9_-]{1,64}$/;

export const stampValue = (exportId: string) => {
  if (!ID.test(exportId)) throw new Error("internal: an export id the stamp can't carry");
  return `v1:${exportId}`;
};
/** What a file's stamp says: no stamp, one export, or a stamp YoSched can't read. */
export type StampRead = { exportId: string } | "unreadable" | null;

type Result = { ok: true; bytes: Uint8Array } | { ok: false; error: string };
class Refuse extends Error {}

const ATTRS = `((?:[^>"']|"[^"]*"|'[^']*')*?)`;
const attrsOf = (s: string) => {
  const out = new Map<string, string>();
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out.set(m[1], unescapeXml(m[3] ?? m[4] ?? ""));
  return out;
};
/** Review #7436 W2: a character reference outside Unicode is refused (read: "unreadable"), never thrown. */
const codePoint = (e: string) => {
  const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  if (!Number.isSafeInteger(n) || n < 1 || n > 0x10ffff) throw new Refuse("The workbook's properties hold a character that does not exist.");
  return String.fromCodePoint(n);
};
const unescapeXml = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) =>
  e === "amp" ? "&" : e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? '"' : e === "apos" ? "'" : codePoint(e));

/** Review #7436 W1: a package-root relationship's Target as a zip entry name (OPC: relative to the
 *  package root; "/x", "./x", "a/../x" and %-escapes all name the same part). Leaving the package is refused. */
function partName(target: string): string {
  let t: string;
  try {
    t = decodeURIComponent(target);
  } catch {
    throw new Refuse("The workbook names its custom properties in a form the export can't read.");
  }
  const out: string[] = [];
  for (const seg of t.replace(/\\/g, "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (out.length === 0) throw new Refuse("The workbook names custom properties outside the file.");
      out.pop();
    } else out.push(seg);
  }
  if (out.length === 0) throw new Refuse("The workbook names its custom properties in a form the export can't read.");
  return out.join("/");
}
const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Only plain elements: no CDATA, comments or processing instructions past the XML declaration. */
function plain(xml: string, part: string): string {
  const body = xml.replace(/^\uFEFF?\s*<\?xml\b[^>]*\?>/, "");
  if (/<!\[CDATA\[|<!--|<\?|<!DOCTYPE/i.test(body)) throw new Refuse(`The workbook's ${part} holds content the export can't safely edit. Save it again in Excel and try again.`);
  return xml;
}

/** The package-root relationship to the custom properties part: its element and the part's name. */
function customRel(rels: string): { el: string; part: string } | null {
  const found: { el: string; part: string }[] = [];
  for (const m of rels.matchAll(new RegExp(`<(?:\\w+:)?Relationship\\b${ATTRS}/?>(?:\\s*</(?:\\w+:)?Relationship>)?`, "g"))) {
    const a = attrsOf(m[1]);
    if (a.get("Type") !== REL_TYPE) continue;
    if ((a.get("TargetMode") ?? "Internal") !== "Internal") throw new Refuse("The workbook's custom properties are stored outside the file.");
    const t = a.get("Target") ?? "";
    found.push({ el: m[0], part: partName(t) });
  }
  if (found.length > 1) throw new Refuse("The workbook names its custom properties twice.");
  return found[0] ?? null;
}

type Prop = { el: string; name: string; pid: number; value: string | null };
function properties(custom: string): Prop[] {
  const out: Prop[] = [];
  for (const m of custom.matchAll(new RegExp(`<(\\w+:)?property\\b${ATTRS}(?:/>|>([\\s\\S]*?)</\\1?property>)`, "g"))) {
    const a = attrsOf(m[2]);
    const lp = /^\s*<(\w+:)?lpwstr>([^<]*)<\/\1?lpwstr>\s*$/.exec(m[3] ?? "");
    out.push({ el: m[0], name: a.get("name") ?? "", pid: Number(a.get("pid")), value: lp ? unescapeXml(lp[2]) : null });
  }
  return out;
}

/** What the stamp says, from the package rels and the custom part (each null when absent). */
export function readStampParts(rels: string | null, readPart: (name: string) => string | null | "too-large"): StampRead {
  try {
    if (rels === null) return null;
    const rel = customRel(plain(rels, "relationships"));
    if (!rel) return null;
    const custom = readPart(rel.part);
    if (custom === null) return null;
    if (custom === "too-large") return "unreadable";
    const ours = properties(plain(custom, "custom properties")).filter((p) => p.name === STAMP_NAME);
    if (ours.length === 0) return null;
    if (ours.length > 1 || ours[0].value === null) return "unreadable";
    const m = /^v1:([A-Za-z0-9_-]{1,64})$/.exec(ours[0].value);
    return m ? { exportId: m[1] } : "unreadable";
  } catch (e) {
    if (e instanceof Refuse) return "unreadable";
    throw e;
  }
}

/** The stamp of an .xlsx, reading only the two small parts it needs (the caller has already
 *  checked the zip with scanZip). */
export function readStamp(bytes: Uint8Array): StampRead {
  let big = false;
  const only = (want: (n: string) => boolean) => {
    try {
      return unzipSync(bytes, { filter: (f) => { if (!want(f.name)) return false; if (f.originalSize > STAMP_PART_MAX) { big = true; return false; } return true; } });
    } catch {
      return null;
    }
  };
  const root = only((n) => n === "_rels/.rels");
  if (root === null) return "unreadable";
  if (big) return "unreadable";
  const rels = root["_rels/.rels"] ? strFromU8(root["_rels/.rels"]) : null;
  return readStampParts(rels, (name) => {
    big = false;
    const got = only((n) => n === name);
    if (got === null) return "too-large";
    if (big) return "too-large";
    return got[name] ? strFromU8(got[name]) : null;
  });
}

function freshRid(rels: string): string {
  const used = new Set([...rels.matchAll(/\bId\s*=\s*["']([^"']*)["']/g)].map((m) => m[1]));
  for (let n = 1; ; n++) if (!used.has(`rId${n}`)) return `rId${n}`;
}

function setStamp(parts: Unzipped, value: string | null): Map<string, Uint8Array> | null {
  const ctName = "[Content_Types].xml";
  const relsName = "_rels/.rels";
  if (!parts[ctName] || !parts[relsName] || !parts["xl/workbook.xml"]) throw new Refuse("The file is not an Excel workbook the export can stamp.");
  const rels = plain(strFromU8(parts[relsName]), "relationships");
  const rel = customRel(rels);
  const changed = new Map<string, Uint8Array>();
  const propXml = (pid: number, v: string) => `<property fmtid="${FMTID}" pid="${pid}" name="${STAMP_NAME}"><vt:lpwstr>${escapeXml(v)}</vt:lpwstr></property>`;

  if (rel) {
    if (!parts[rel.part]) throw new Refuse("The workbook's custom properties are missing from the file.");
    const custom = plain(strFromU8(parts[rel.part]), "custom properties");
    const props = properties(custom);
    const ours = props.filter((p) => p.name === STAMP_NAME);
    if (ours.length > 1) throw new Refuse("The workbook carries two YoSched stamps. Delete the YoSchedExport property in Excel (File › Info › Properties) and try again.");
    let next: string;
    if (ours.length === 1) {
      if (value === null) next = custom.replace(ours[0].el, "");
      else if (ours[0].value === value) return null;
      else {
        // Keep its pid and fmtid; only the value changes (as a string, whatever type it had).
        const open = /^<(\w+:)?property\b[^>]*?\/?>/.exec(ours[0].el)![0].replace(/\/>$/, ">");
        const prefix = /^<(\w+:)?property/.exec(open)![1] ?? "";
        const vt = /\bxmlns:vt\s*=/.test(custom) ? "vt" : null;
        if (!vt) throw new Refuse("The workbook's custom properties use a form the export can't edit.");
        next = custom.replace(ours[0].el, `${open}<vt:lpwstr>${escapeXml(value)}</vt:lpwstr></${prefix}property>`);
      }
    } else {
      if (value === null) return null;
      if (!/\bxmlns:vt\s*=\s*["']http:\/\/schemas\.openxmlformats\.org\/officeDocument\/2006\/docPropsVTypes["']/.test(custom)
        || /<\w+:property\b/.test(custom)) throw new Refuse("The workbook's custom properties use a form the export can't edit.");
      const close = custom.lastIndexOf("</Properties>");
      const selfClosed = /<Properties\b[^>]*\/>\s*$/.exec(custom);
      const pid = Math.max(1, ...props.map((p) => (Number.isInteger(p.pid) ? p.pid : 1))) + 1;
      if (close >= 0) next = custom.slice(0, close) + propXml(pid, value) + custom.slice(close);
      else if (selfClosed) next = custom.slice(0, selfClosed.index) + selfClosed[0].replace(/\/>\s*$/, ">") + propXml(pid, value) + "</Properties>";
      else throw new Refuse("The workbook's custom properties could not be read.");
    }
    changed.set(rel.part, strToU8(next));
    return changed;
  }

  if (value === null) return null;
  const part = "docProps/custom.xml";
  if (parts[part]) throw new Refuse("The workbook holds a custom properties part it does not name.");
  const ct = plain(strFromU8(parts[ctName]), "content types");
  const ctClose = ct.lastIndexOf("</Types>");
  const relsClose = rels.lastIndexOf("</Relationships>");
  if (ctClose < 0 || relsClose < 0) throw new Refuse("The file is not an Excel workbook the export can stamp.");
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<Properties xmlns="${NS_CUSTOM}" xmlns:vt="${NS_VT}">${propXml(2, value)}</Properties>`;
  changed.set(part, strToU8(xml));
  if (!new RegExp(`PartName\\s*=\\s*["']/${part.replace(/[.]/g, "\\.")}["']`).test(ct)) {
    changed.set(ctName, strToU8(ct.slice(0, ctClose) + `<Override PartName="/${part}" ContentType="${CT_CUSTOM}"/>` + ct.slice(ctClose)));
  }
  changed.set(relsName, strToU8(rels.slice(0, relsClose) + `<Relationship Id="${freshRid(rels)}" Type="${REL_TYPE}" Target="${part}"/>` + rels.slice(relsClose)));
  return changed;
}

/** Set the stamp to `value` ("v1:<id>"), or remove it (null). Unchanged bytes when nothing changes. */
export function writeStamp(bytes: Uint8Array, value: string | null): Result {
  try {
    let parts: Unzipped;
    try {
      parts = unzipSync(bytes);
    } catch {
      return { ok: false, error: "The file is not an Excel workbook the export can stamp." };
    }
    const changed = setStamp(parts, value);
    if (!changed) return { ok: true, bytes };
    const out: Record<string, Uint8Array> = {};
    for (const name of Object.keys(parts)) out[name] = changed.get(name) ?? parts[name];
    for (const [name, data] of changed) if (!(name in out)) out[name] = data;
    return { ok: true, bytes: zipSync(out) };
  } catch (e) {
    if (e instanceof Refuse) return { ok: false, error: e.message };
    throw e;
  }
}
