/**
 * Card #1029 S3: "Get from YoSched", the parts with no database. A prepared list is what the person's spreadsheet
 * macro (connector-macro.ts, YoSchedGetFromYoSched) writes into the workbook it sent, and what it checks first:
 *
 *   W rows: a cell YoSched writes: its old value (exactly what the sent workbook held there) and its new one.
 *   A rows (anchors, review #7462): cells that decided WHERE each value goes: the header block (person and
 *     column headers, month titles) and the date (and day) column of every row from the header down to the
 *     last written row, blanks included. A row inserted or deleted, a column moved, a header renamed or a date
 *     changed since the workbook was sent changes one of them, so the macro writes nothing.
 *
 * preflight() is the macro's check, line for line: the tested model of the VBA (which is checked by string tests).
 * The list travels as tab-separated text with an END line (a cut-off body is detected); every field is escaped.
 */
import type { RawCell, RawScalar, RawSheet } from "./merge-file-read";
import type { MatchedSheet } from "./merge-file-match";
import type { OriginalWrite } from "./merge-original";
import { colLetters } from "./xlsx-patch";

/** E empty, S text (exact), N number, D a date (its day, yyyy-mm-dd). */
export type OldKind = "E" | "S" | "N" | "D";
export type ListRow =
  | { t: "W"; sheet: string; ref: string; oldKind: "E" | "S" | "N"; oldRaw: string; newKind: "E" | "S"; newText: string }
  | { t: "A"; sheet: string; ref: string; oldKind: OldKind; oldRaw: string };

/** A target's old text longer than this is refused (no schedule cell; the macro's journal stays small). */
export const OLD_TEXT_MAX = 2000;
export const LIST_VERSION = "1";
export const LIST_MAGIC = "YOSCHED-WRITES";

const isFormula = (c: RawCell | undefined): c is { formula: string; result: RawScalar } =>
  typeof c === "object" && c !== null && "formula" in c;

/** How a raw cell is checked: its value (a formula's cached result for an anchor). */
export function expectedOf(v: RawScalar | undefined): { kind: OldKind; raw: string } {
  if (v === null || v === undefined) return { kind: "E", raw: "" };
  if (typeof v === "string") return v === "" ? { kind: "E", raw: "" } : { kind: "S", raw: v };
  if (typeof v === "number") return { kind: "N", raw: String(v) };
  return { kind: "D", raw: v.date.slice(0, 10) };
}

export type BuildRefusal = { why: "formula" | "date" | "long"; sheet: string; ref: string };
export type BuildResult = { ok: true; rows: ListRow[]; writes: number } | { ok: false; refusals: BuildRefusal[] } | { ok: false; tooMany: true };

/** The list for an original-layout export: its writes (with the sent workbook's old values) and the anchors of
 *  every sheet written to. `sheets` are the SENT workbook's cells (what the writes go into). */
export function buildList(a: { writes: readonly OriginalWrite[]; sheets: readonly RawSheet[]; matched: readonly MatchedSheet[]; maxCells: number }): BuildResult {
  const raw = new Map(a.sheets.map((s) => [s.name, s] as const));
  const cell = (sheet: string, row: number, col: number): RawCell | undefined => raw.get(sheet)?.rows[row]?.[col] ?? undefined;
  const refusals: BuildRefusal[] = [];
  const rows: ListRow[] = [];
  const bySheet = new Map<string, OriginalWrite[]>();
  for (const w of a.writes) {
    const list = bySheet.get(w.sheet) ?? [];
    list.push(w);
    bySheet.set(w.sheet, list);
  }
  for (const [sheet, ws] of bySheet) {
    const m = a.matched.find((s) => s.name === sheet);
    if (!m || !raw.has(sheet)) throw new Error("internal: a write on a sheet the match did not read");
    let lastRow = -1;
    let lastCol = Math.max(m.dateCol, m.dayCol ?? -1);
    for (const c of m.columns) if (c.target) lastCol = Math.max(lastCol, c.col);
    for (const w of ws) {
      lastRow = Math.max(lastRow, w.row);
      lastCol = Math.max(lastCol, w.col);
      const ref = `${colLetters(w.col)}${w.row + 1}`;
      const old = cell(sheet, w.row, w.col);
      if (isFormula(old)) { refusals.push({ why: "formula", sheet, ref }); continue; }
      const e = expectedOf(old);
      if (e.kind === "D") { refusals.push({ why: "date", sheet, ref }); continue; }
      if (e.raw.length > OLD_TEXT_MAX) { refusals.push({ why: "long", sheet, ref }); continue; }
      const newKind = w.value.kind === "empty" ? "E" : "S";
      const newText = w.value.kind === "text" ? w.value.text : w.value.kind === "number" ? String(w.value.n) : "";
      rows.push({ t: "W", sheet, ref, oldKind: e.kind, oldRaw: e.raw, newKind, newText });
    }
    // Anchors: the header block (title rows included) across every column that matters …
    const anchor = (row: number, col: number) => {
      const c = cell(sheet, row, col);
      const e = expectedOf(isFormula(c) ? c.result : c);
      rows.push({ t: "A", sheet, ref: `${colLetters(col)}${row + 1}`, oldKind: e.kind, oldRaw: e.raw });
    };
    for (let r = 0; r <= m.headerRow; r++) for (let c = 0; c <= lastCol; c++) anchor(r, c);
    // … and the date (and day) column of every row below it, down to the last written row, blanks included.
    for (let r = m.headerRow + 1; r <= lastRow; r++) {
      anchor(r, m.dateCol);
      if (m.dayCol !== null && m.dayCol !== m.dateCol) anchor(r, m.dayCol);
    }
    if (rows.length > a.maxCells) return { ok: false, tooMany: true };
  }
  if (refusals.length) return { ok: false, refusals };
  return { ok: true, rows, writes: rows.filter((r) => r.t === "W").length };
}

export function refusalText(r: BuildResult): string {
  if (r.ok) return "";
  if ("tooMany" in r) return "There are too many cells for the spreadsheet to check. Export fewer days.";
  const why = { formula: "holds a formula", date: "holds a date", long: "holds a long text" };
  const named = r.refusals.slice(0, 5).map((x) => `${x.sheet}!${x.ref} ${why[x.why]}`).join("; ");
  const more = r.refusals.length > 5 ? ` and ${r.refusals.length - 5} more` : "";
  return `YoSched won't write into these cells from the spreadsheet: ${named}${more}. Use Export instead, or change those cells first.`;
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/\t/g, "\\t").replace(/\n/g, "\\n").replace(/\r/g, "\\r");
const unesc = (s: string) => s.replace(/\\(.)/g, (_, c: string) => (c === "t" ? "\t" : c === "n" ? "\n" : c === "r" ? "\r" : c));

export type ListHeader = { exportId: string; sentSha256: string; stamp: string; fileName: string };

/** The list as the macro reads it: a header line, one line per row, and END with the row count. */
export function encodeList(h: ListHeader, rows: readonly ListRow[]): string {
  const lines = [[LIST_MAGIC, LIST_VERSION, h.exportId, h.sentSha256, h.stamp, String(rows.length), h.fileName].map(esc).join("\t")];
  for (const r of rows) {
    lines.push((r.t === "W" ? ["W", r.sheet, r.ref, r.oldKind, r.oldRaw, r.newKind, r.newText] : ["A", r.sheet, r.ref, r.oldKind, r.oldRaw, "", ""]).map(esc).join("\t"));
  }
  lines.push(`END\t${rows.length}`);
  return lines.join("\n") + "\n";
}

/** The macro's reading of the list (ParseList in the VBA), for tests: null when it is not a whole list. */
export function parseList(text: string): { header: ListHeader; rows: ListRow[] } | null {
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  if (lines.length < 2) return null;
  const head = lines[0].split("\t").map(unesc);
  if (head[0] !== LIST_MAGIC || head[1] !== LIST_VERSION || head.length !== 7) return null;
  const count = Number(head[5]);
  const end = lines[lines.length - 1].split("\t");
  if (end[0] !== "END" || Number(end[1]) !== count || lines.length !== count + 2) return null;
  const rows: ListRow[] = [];
  for (const line of lines.slice(1, -1)) {
    const f = line.split("\t").map(unesc);
    if (f.length !== 7) return null;
    if (f[0] === "W") rows.push({ t: "W", sheet: f[1], ref: f[2], oldKind: f[3] as "E" | "S" | "N", oldRaw: f[4], newKind: f[5] as "E" | "S", newText: f[6] });
    else if (f[0] === "A") rows.push({ t: "A", sheet: f[1], ref: f[2], oldKind: f[3] as OldKind, oldRaw: f[4] });
    else return null;
  }
  return { header: { exportId: head[2], sentSha256: head[3], stamp: head[4], fileName: head[6] }, rows };
}

/** A cell as the macro sees it (the model of Excel's Range): Value2 (a number for a date), whether it holds a
 *  formula, the day when it shows a date, and whether it sits inside a merged area other than its first cell. */
export type ModelCell = { value2: null | string | number; formula?: boolean; date?: string; mergedInside?: boolean };
export type ModelBook = Map<string, Map<string, ModelCell>>;

/** The macro's check of one cell against its expected value (CellMatches in the VBA). A written cell needs its
 *  exact value and no formula; an anchor is compared by value, a formula's result included. */
export function cellMatches(c: ModelCell | undefined, kind: OldKind, raw: string, written: boolean): boolean {
  const cc: ModelCell = c ?? { value2: null };
  if (written && cc.formula) return false;
  switch (kind) {
    case "E": return cc.value2 === null || cc.value2 === "";
    case "S": return typeof cc.value2 === "string" && cc.value2 === raw;
    case "N": return typeof cc.value2 === "number" && cc.value2 === Number(raw);
    case "D": return cc.date !== undefined && cc.date === raw;
  }
}

/** The macro's preflight (step 4): every sheet exists, no written cell is inside a merged area, every row holds
 *  its expected value. The first failure, or null (write all). */
export function preflight(book: ModelBook, rows: readonly ListRow[]): { sheet: string; ref: string; why: "sheet" | "merged" | "changed" } | null {
  for (const r of rows) {
    const s = book.get(r.sheet);
    if (!s) return { sheet: r.sheet, ref: r.ref, why: "sheet" };
    const c = s.get(r.ref);
    if (r.t === "W" && c?.mergedInside) return { sheet: r.sheet, ref: r.ref, why: "merged" };
    if (!cellMatches(c, r.oldKind, r.oldRaw, r.t === "W")) return { sheet: r.sheet, ref: r.ref, why: "changed" };
  }
  return null;
}
