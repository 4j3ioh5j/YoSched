/**
 * Card #611 slice 6b-2a: write values into an uploaded .xlsx IN PLACE. Only the target cells of the
 * target worksheets change, edited in the worksheet XML; every other zip part keeps its exact
 * bytes (loading and saving through a library drops what it does not model: review #3645).
 * Refused before anything is written, naming the sheet and cell: a target holding a formula or
 * inside any formula's range (array and shared followers hold only cached values), a protected
 * sheet, a merged cell that is not its range's top-left, a rich-value cell, and any sheet data the
 * patcher does not understand (CDATA, comments, processing instructions, rows or cells without r).
 */
import { unzipSync, zipSync, strFromU8, strToU8 } from "fflate";

export type CellValue = { kind: "text"; text: string } | { kind: "number"; n: number } | { kind: "empty" };
export type CellWrite = { sheet: string; ref: string; value: CellValue };
type Result = { ok: true; bytes: Uint8Array } | { ok: false; error: string };

export function colLetters(col0: number): string {
  let s = "";
  for (let n = col0 + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}
const colIndex = (letters: string) => [...letters].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0) - 1;
function parseRef(ref: string): { col: number; row: number } | null {
  const m = /^([A-Z]{1,3})(\d{1,7})$/.exec(ref);
  return m ? { col: colIndex(m[1]), row: Number(m[2]) } : null;
}
type Range = { c1: number; r1: number; c2: number; r2: number; ref: string };
function parseRange(raw: string): Range | null {
  // "$B$2:$B$3" and "Sheet!B2" mean the same cells as "B2:B3" and "B2" (review #3650).
  const ref = raw.replace(/\$/g, "").replace(/^.*!/, "").trim().toUpperCase();
  const [a, b] = ref.split(":");
  const p = parseRef(a);
  const q = b ? parseRef(b) : p;
  if (!p || !q) return null;
  return { c1: Math.min(p.col, q.col), r1: Math.min(p.row, q.row), c2: Math.max(p.col, q.col), r2: Math.max(p.row, q.row), ref };
}
const inside = (r: Range, p: { col: number; row: number }) => p.col >= r.c1 && p.col <= r.c2 && p.row >= r.r1 && p.row <= r.r2;

const ATTRS = `((?:[^>"']|"[^"]*"|'[^']*')*?)`;
const attrsOf = (s: string) => {
  const out = new Map<string, string>();
  for (const m of s.matchAll(/([\w:.-]+)\s*=\s*("([^"]*)"|'([^']*)')/g)) out.set(m[1], unescape(m[3] ?? m[4] ?? ""));
  return out;
};
const unescape = (s: string) => s.replace(/&(amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);/gi, (_m, e: string) =>
  e === "amp" ? "&" : e === "lt" ? "<" : e === "gt" ? ">" : e === "quot" ? '"' : e === "apos" ? "'" : String.fromCodePoint(e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)));
const escapeXml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

type Cell = { ref: string; col: number; attrs: string; raw: string };
type Row = { r: number; attrs: string; cells: Cell[]; raw: string; changed: boolean };

class Refuse extends Error {}

function cellXml(ref: string, oldAttrs: string, v: CellValue): string {
  // Keep every attribute but the type (and the value-metadata ones refused earlier).
  const kept = [...attrsOf(oldAttrs)].filter(([k]) => k !== "r" && k !== "t").map(([k, val]) => ` ${k}="${escapeXml(val)}"`).join("");
  if (v.kind === "empty") return `<c r="${ref}"${kept}/>`;
  if (v.kind === "number") return `<c r="${ref}"${kept}><v>${v.n}</v></c>`;
  return `<c r="${ref}"${kept} t="inlineStr"><is><t xml:space="preserve">${escapeXml(v.text)}</t></is></c>`;
}

function patchSheet(name: string, xml: string, writes: readonly CellWrite[]): string {
  const where = (ref: string) => `"${name}" ${ref}`;
  const prot = /<sheetProtection\b([^>]*)>/.exec(xml);
  if (prot && /^(1|true)$/i.test(attrsOf(prot[1]).get("sheet") ?? "")) throw new Refuse(`Sheet "${name}" is protected, so the export can't be written into it. Unprotect the sheet in Excel and import it again.`);
  const merges = [...xml.matchAll(new RegExp(`<mergeCell\\b${ATTRS}/?>`, "g"))].flatMap((m) => { const r = parseRange(attrsOf(m[1]).get("ref") ?? ""); return r ? [r] : []; });
  const formulas = [...xml.matchAll(new RegExp(`<f\\b${ATTRS}/?>`, "g"))].flatMap((m) => { const r = parseRange(attrsOf(m[1]).get("ref") ?? ""); return r ? [r] : []; });

  const open = xml.indexOf("<sheetData");
  if (open < 0) throw new Refuse(`Sheet "${name}" has no cell data the export can read.`);
  const openEnd = xml.indexOf(">", open);
  const selfClosing = xml[openEnd - 1] === "/";
  const close = selfClosing ? openEnd + 1 : xml.indexOf("</sheetData>", openEnd);
  if (close < 0) throw new Refuse(`Sheet "${name}" could not be read.`);
  const body = selfClosing ? "" : xml.slice(openEnd + 1, close);
  if (/<!\[CDATA\[|<!--|<\?/.test(body)) throw new Refuse(`Sheet "${name}" holds content the export can't safely edit. Save it again in Excel and import it again.`);

  const rows: Row[] = [];
  const rowRe = new RegExp(`<row\\b${ATTRS}(?:\\/>|>([\\s\\S]*?)<\\/row>)`, "g");
  let rest = body;
  for (const m of body.matchAll(rowRe)) {
    rest = rest.replace(m[0], "");
    const r = Number(attrsOf(m[1]).get("r"));
    if (!Number.isInteger(r) || r < 1) throw new Refuse(`Sheet "${name}" has a row the export can't place. Save it again in Excel and import it again.`);
    const cells: Cell[] = [];
    let cellRest = m[2] ?? "";
    for (const c of (m[2] ?? "").matchAll(new RegExp(`<c\\b${ATTRS}(?:\\/>|>([\\s\\S]*?)<\\/c>)`, "g"))) {
      cellRest = cellRest.replace(c[0], "");
      const ref = attrsOf(c[1]).get("r") ?? "";
      const p = parseRef(ref);
      if (!p) throw new Refuse(`Sheet "${name}" has a cell the export can't place. Save it again in Excel and import it again.`);
      cells.push({ ref, col: p.col, attrs: c[1], raw: c[0] });
    }
    if (cellRest.trim()) throw new Refuse(`Sheet "${name}" row ${r} holds content the export can't safely edit.`);
    rows.push({ r, attrs: m[1], cells, raw: m[0], changed: false });
  }
  if (rest.trim()) throw new Refuse(`Sheet "${name}" holds content the export can't safely edit. Save it again in Excel and import it again.`);

  for (const w of writes) {
    const p = parseRef(w.ref);
    if (!p) throw new Refuse(`The cell ${where(w.ref)} is not a cell address.`);
    const f = formulas.find((r) => inside(r, p));
    if (f) throw new Refuse(`${where(w.ref)} is part of a formula (${f.ref}), so the export won't overwrite it. Replace the formula with values, or leave that column out.`);
    const mg = merges.find((r) => inside(r, p));
    if (mg && !(mg.c1 === p.col && mg.r1 === p.row)) throw new Refuse(`${where(w.ref)} is inside merged cells (${mg.ref}), so the export won't write into it.`);
    let row = rows.find((r) => r.r === p.row);
    if (!row) { row = { r: p.row, attrs: ` r="${p.row}"`, cells: [], raw: "", changed: true }; rows.push(row); rows.sort((a, b) => a.r - b.r); }
    const at = row.cells.findIndex((c) => c.col === p.col);
    const old = at >= 0 ? row.cells[at] : null;
    if (old) {
      const inner = old.raw.slice(old.raw.indexOf(">") + 1);
      if (/<f\b/.test(inner)) throw new Refuse(`${where(w.ref)} holds a formula, so the export won't overwrite it.`);
      const a = attrsOf(old.attrs);
      if (a.has("vm") || a.has("cm")) throw new Refuse(`${where(w.ref)} holds a rich value the export can't edit.`);
    }
    const cell: Cell = { ref: w.ref, col: p.col, attrs: old?.attrs ?? "", raw: cellXml(w.ref, old?.attrs ?? "", w.value) };
    if (at >= 0) row.cells[at] = cell; else { row.cells.push(cell); row.cells.sort((a, b) => a.col - b.col); }
    row.changed = true;
  }

  const newBody = rows.map((r) => {
    if (!r.changed) return r.raw;
    // "spans" is an optional hint that a new cell could contradict: drop it on changed rows.
    const attrs = [...attrsOf(r.attrs)].filter(([k]) => k !== "spans").map(([k, v]) => ` ${k}="${escapeXml(v)}"`).join("");
    return r.cells.length ? `<row${attrs}>${r.cells.map((c) => c.raw).join("")}</row>` : `<row${attrs}/>`;
  }).join("");
  const head = selfClosing ? xml.slice(0, open) + "<sheetData>" : xml.slice(0, openEnd + 1);
  const tail = selfClosing ? "</sheetData>" + xml.slice(close) : xml.slice(close);
  return head + newBody + tail;
}

export function patchXlsx(bytes: Uint8Array, writes: readonly CellWrite[]): Result {
  try {
    const parts = unzipSync(bytes);
    const workbook = parts["xl/workbook.xml"];
    const rels = parts["xl/_rels/workbook.xml.rels"];
    if (!workbook || !rels) return { ok: false, error: "The file is not an Excel workbook the export can write into." };
    const ridByName = new Map<string, string>();
    for (const m of strFromU8(workbook).matchAll(new RegExp(`<sheet\\b${ATTRS}/?>`, "g"))) {
      const a = attrsOf(m[1]);
      const rid = a.get("r:id") ?? [...a].find(([k]) => k.endsWith(":id"))?.[1];
      if (a.has("name") && rid) ridByName.set(a.get("name")!, rid);
    }
    const partById = new Map<string, string>();
    for (const m of strFromU8(rels).matchAll(new RegExp(`<Relationship\\b${ATTRS}/?>`, "g"))) {
      const a = attrsOf(m[1]);
      const target = a.get("Target") ?? "";
      if (a.has("Id")) partById.set(a.get("Id")!, target.startsWith("/") ? target.slice(1) : `xl/${target}`);
    }
    const bySheet = new Map<string, CellWrite[]>();
    for (const w of writes) (bySheet.get(w.sheet) ?? bySheet.set(w.sheet, []).get(w.sheet)!).push(w);
    const out: Record<string, Uint8Array> = {};
    const patched = new Map<string, Uint8Array>();
    for (const [sheetName, ws] of bySheet) {
      const part = partById.get(ridByName.get(sheetName) ?? "");
      if (!part || !parts[part]) return { ok: false, error: `The sheet "${sheetName}" was not found in the file.` };
      patched.set(part, strToU8(patchSheet(sheetName, strFromU8(parts[part]), ws)));
    }
    for (const name of Object.keys(parts)) out[name] = patched.get(name) ?? parts[name];
    return { ok: true, bytes: zipSync(out) };
  } catch (e) {
    if (e instanceof Refuse) return { ok: false, error: e.message };
    throw e;
  }
}
