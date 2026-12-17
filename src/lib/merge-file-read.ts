// Card #611 slice 1: read an uploaded schedule file (.xlsx or .csv) into plain sheets of
// cells, for the merge matcher. Every size cap is applied before or while decoding: the
// upload's bytes first, then the real inflated size of the workbook's zip (counted while
// inflating, so a zip that understates its sizes is still caught), then sheets, rows and cells.
// Server-only: exceljs is loaded on demand.

import { Unzip, UnzipInflate } from "fflate";
import { readStamp, type StampRead } from "./xlsx-stamp";

/** One cell as the matcher sees it. Dates are ISO days; a formula keeps its cached result. */
export type RawScalar = null | string | number | { date: string };
export type RawCell = RawScalar | { formula: string; result: RawScalar };
export type RawSheet = { name: string; rows: RawCell[][] };

export type CsvEncoding = "utf-8" | "utf-16le" | "utf-16be" | "windows-1252";
export type CsvFormat = {
  delimiter: string;
  lineEnding: "\r\n" | "\n" | "\r";
  bom: boolean;
  encoding: CsvEncoding;
  trailingNewline: boolean;
};
export type CsvOverride = Partial<Pick<CsvFormat, "delimiter" | "encoding">>;

/** The caps a Setting will hold (card #611 slice 3); these are its defaults. */
export type ReadLimits = { maxBytes: number; maxUnzippedBytes: number; maxSheets: number; maxRows: number; maxCells: number };
export const DEFAULT_READ_LIMITS: ReadLimits = {
  maxBytes: 10 * 1024 * 1024,
  maxUnzippedBytes: 100 * 1024 * 1024,
  maxSheets: 60,
  maxRows: 2000,
  maxCells: 500_000,
};

export type ReadErrorCode =
  | "too-large"
  | "unzipped-too-large"
  | "too-many-sheets"
  | "too-many-rows"
  | "too-many-cells"
  | "macros"
  | "corrupt"
  | "unsupported-type";

export type ReadResult =
  /** Card #1030 S3: `stamp` is the workbook's YoSched export stamp (null: none). */
  | { ok: true; kind: "xlsx"; sheets: RawSheet[]; stamp: StampRead }
  | { ok: true; kind: "csv"; sheets: RawSheet[]; csv: CsvFormat }
  | { ok: false; code: ReadErrorCode; error: string };

const fail = (code: ReadErrorCode, error: string): ReadResult => ({ ok: false, code, error });
export const isZip = (b: Uint8Array) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const ext = (name: string) => (/\.([a-z0-9]+)$/i.exec(name.trim())?.[1] ?? "").toLowerCase();
const mb = (n: number) => `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;

export async function readScheduleFile(name: string, bytes: Uint8Array, limits: ReadLimits, csvOverride: CsvOverride = {}): Promise<ReadResult> {
  if (bytes.length > limits.maxBytes) return fail("too-large", `The file is ${mb(bytes.length)}; the limit is ${mb(limits.maxBytes)}.`);
  const e = ext(name);
  if (isZip(bytes)) return readXlsx(bytes, limits);
  if (e === "xlsx" || e === "xlsm") return fail("corrupt", "The file is not a readable Excel workbook.");
  if (e === "csv" || e === "txt") return readCsv(name, bytes, limits, csvOverride);
  return fail("unsupported-type", "Only .xlsx and .csv files can be imported.");
}

// ---------------------------------------------------------------------------------------------
// xlsx

type ZipScan = { ok: true } | { ok: false; code: "unzipped-too-large" | "macros" | "corrupt" | "too-many-sheets" | "too-many-rows" | "too-many-cells"; error: string };

const WORKSHEET = /^xl\/worksheets\/[^/]+\.xml$/i;
// An element's open tag, with any namespace prefix; quoted values may hold ">" (never "<").
const SHEET_TAG = /<(?:[A-Za-z_][\w.-]*:)?(row|c|mergeCell)(?=[\s/>])((?:[^<>"']|"[^"]*"|'[^']*')*)>/g;
// Whether a "<" starts a tag that is complete in this text.
const WHOLE_TAG = /<(?:[^<>"']|"[^"]*"|'[^']*')*>/y;
// One attribute at a time from the start of the tag: the whole name (any letters, a prefix
// included) up to "=", then a quoted value. Never a name's tail ("é:r" is not "r").
const ATTR = /\s+([^\s=<>"'/]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/y;
const MAX_TAG = 16384; // an open tag longer than this is not a worksheet we can read

const XML_ENTITIES: Record<string, string> = { lt: "<", gt: ">", amp: "&", quot: '"', apos: "'" };

/** An attribute's value as an XML parser reads it: character and entity references decoded. */
function decodeXml(v: string): string {
  return v.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, ref: string) => {
    if (ref[0] !== "#") return XML_ENTITIES[ref] ?? all;
    const n = ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : Number(ref.slice(1));
    return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : all;
  });
}

/** One unprefixed attribute of an open tag, decoded, or undefined. */
function attr(tag: string, name: string): string | undefined {
  ATTR.lastIndex = 0;
  for (let m = ATTR.exec(tag); m; m = ATTR.exec(tag)) if (m[1] === name) return decodeXml(m[2] ?? m[3]).trim();
  return undefined;
}

/** "AB12" → { col: 28, row: 12 } (1-based). */
function cellRef(ref: string): { col: number; row: number } | null {
  const m = /^\$?([A-Z]{1,3})\$?(\d{1,7})$/i.exec(ref);
  if (!m) return null;
  let col = 0;
  for (const ch of m[1].toUpperCase()) col = col * 26 + (ch.charCodeAt(0) - 64);
  return { col, row: Number(m[2]) };
}

/**
 * Counts what exceljs will build from one worksheet's XML, chunk by chunk: the highest row
 * number (a sparse <row r="5000"> counts as 5000 rows), every <c> element (styled blanks and
 * formulas without a cached value included), each row's width up to its rightmost cell, and every
 * cell a merged range covers. An open tag split across two chunks is carried to the next one.
 */
class SheetCounter {
  private tail = "";
  private lastRow = 0;
  private rowWidth = 0;
  maxRow = 0;
  cells = 0;
  width = 0;
  merged = 0;
  feed(chunk: string): boolean {
    const text = this.tail + chunk;
    // Carry an open tag that is not complete yet (a ">" inside its quoted value doesn't end it).
    const lt = text.lastIndexOf("<");
    let cut = text.length;
    if (lt >= 0) {
      WHOLE_TAG.lastIndex = lt;
      if (!WHOLE_TAG.test(text)) cut = lt;
    }
    this.tail = text.slice(cut);
    if (this.tail.length > MAX_TAG) return false;
    for (const m of text.slice(0, cut).matchAll(SHEET_TAG)) {
      const ref = attr(m[2], m[1] === "mergeCell" ? "ref" : "r");
      if (m[1] === "row") {
        this.width += this.rowWidth;
        this.rowWidth = 0;
        const n = ref && /^\d+$/.test(ref) ? Number(ref) : this.lastRow + 1;
        this.lastRow = n;
        this.maxRow = Math.max(this.maxRow, n);
      } else if (m[1] === "c") {
        this.cells++;
        const at = ref ? cellRef(ref) : null;
        this.rowWidth = Math.max(this.rowWidth + (at ? 0 : 1), at?.col ?? 0);
        if (at) this.maxRow = Math.max(this.maxRow, at.row);
      } else if (ref) {
        const [a, b] = ref.split(":").map(cellRef);
        if (a && b) {
          this.merged += (Math.abs(b.col - a.col) + 1) * (Math.abs(b.row - a.row) + 1);
          this.maxRow = Math.max(this.maxRow, a.row, b.row);
        }
      }
    }
    return true;
  }
  /** Cells exceljs may hold, at the most. */
  get size(): number {
    return Math.max(this.cells + this.merged, this.width + this.rowWidth + this.merged);
  }
}

/**
 * Inflate every entry once, counting real bytes and stopping at the cap; refuse macros. The input
 * is pushed in small slices so no single inflated chunk can be far larger than the cap (deflate
 * expands at most about 1032 to 1). While a worksheet inflates, SheetCounter measures what exceljs
 * would build from it, so a sheet over the row or cell cap stops here, before exceljs loads it.
 * `observe` sees each inflated chunk's size (tests).
 */
export function scanZip(bytes: Uint8Array, limits: Pick<ReadLimits, "maxUnzippedBytes" | "maxSheets" | "maxRows" | "maxCells">, observe?: (chunk: number) => void): ZipScan {
  let total = 0;
  let cells = 0;
  let sheets = 0;
  let stop: ZipScan | null = null;
  let macros = false;
  let broken = false;
  const latin1 = new TextDecoder("latin1");
  try {
    const uz = new Unzip((file) => {
      if (stop) return;
      if (/(^|\/)vbaProject\.bin$/i.test(file.name)) {
        macros = true;
        return;
      }
      const isSheet = WORKSHEET.test(file.name);
      if (isSheet && ++sheets > limits.maxSheets) {
        stop = { ok: false, code: "too-many-sheets", error: `The workbook has more than ${limits.maxSheets} sheets.` };
        return;
      }
      const counter = isSheet ? new SheetCounter() : null;
      file.ondata = (err, data) => {
        if (stop) return;
        if (err) { broken = true; return; }
        observe?.(data.length);
        total += data.length;
        if (total > limits.maxUnzippedBytes) {
          stop = { ok: false, code: "unzipped-too-large", error: `The workbook unpacks to more than ${mb(limits.maxUnzippedBytes)}.` };
          file.terminate();
          return;
        }
        if (!counter) return;
        cells -= counter.size;
        const fine = counter.feed(latin1.decode(data));
        cells += counter.size;
        if (!fine) {
          broken = true;
          file.terminate();
        } else if (counter.maxRow > limits.maxRows) {
          stop = { ok: false, code: "too-many-rows", error: `A sheet has more than ${limits.maxRows} rows.` };
          file.terminate();
        } else if (cells > limits.maxCells) {
          stop = { ok: false, code: "too-many-cells", error: `The workbook has more than ${limits.maxCells} cells.` };
          file.terminate();
        }
      };
      file.start();
    });
    uz.register(UnzipInflate);
    const slice = Math.min(65536, Math.max(256, Math.floor(limits.maxUnzippedBytes / 2048)));
    for (let at = 0; at < bytes.length && !stop && !macros && !broken; at += slice) {
      const end = Math.min(bytes.length, at + slice);
      uz.push(bytes.subarray(at, end), end === bytes.length);
    }
  } catch {
    broken = true;
  }
  if (macros) return { ok: false, code: "macros", error: "Workbooks with macros can't be imported. Save it as an .xlsx without macros." };
  if (stop) return stop;
  if (broken) return { ok: false, code: "corrupt", error: "The file is not a readable Excel workbook." };
  return { ok: true };
}

const isoUTC = (d: Date) => d.toISOString().slice(0, 10);

function scalarOf(v: unknown): RawScalar {
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v === "" ? null : v;
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : { date: isoUTC(v) };
  if (typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (Array.isArray(o.richText)) {
      const t = (o.richText as { text?: unknown }[]).map((r) => (typeof r.text === "string" ? r.text : "")).join("");
      return t === "" ? null : t;
    }
    if ("text" in o) return scalarOf(o.text);
    if ("error" in o) return String(o.error);
  }
  return null;
}

function cellOf(v: unknown): RawCell {
  if (v && typeof v === "object" && !(v instanceof Date)) {
    const o = v as Record<string, unknown>;
    if (typeof o.formula === "string" || typeof o.sharedFormula === "string") {
      return { formula: String(o.formula ?? o.sharedFormula), result: scalarOf(o.result) };
    }
  }
  return scalarOf(v);
}

async function readXlsx(bytes: Uint8Array, limits: ReadLimits): Promise<ReadResult> {
  const scan = scanZip(bytes, limits);
  if (!scan.ok) return fail(scan.code, scan.error);
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(bytes as unknown as ArrayBuffer);
  } catch {
    return fail("corrupt", "The file is not a readable Excel workbook.");
  }
  if (wb.worksheets.length > limits.maxSheets) return fail("too-many-sheets", `The workbook has ${wb.worksheets.length} sheets; the limit is ${limits.maxSheets}.`);
  const MERGE = 1; // exceljs ValueType.Merge: a cell covered by a merged range's master
  let cells = 0;
  const sheets: RawSheet[] = [];
  for (const ws of wb.worksheets) {
    if (ws.rowCount > limits.maxRows) return fail("too-many-rows", `Sheet "${ws.name}" has ${ws.rowCount} rows; the limit is ${limits.maxRows}.`);
    const rows: RawCell[][] = Array.from({ length: ws.rowCount }, () => []);
    let tooMany = false;
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      const out: RawCell[] = [];
      row.eachCell({ includeEmpty: false }, (cell, colNumber) => {
        if (tooMany) return;
        if (cell.type === MERGE) return;
        const v = cellOf(cell.value);
        if (v === null) return;
        if (++cells > limits.maxCells) { tooMany = true; return; }
        out[colNumber - 1] = v;
      });
      for (let i = 0; i < out.length; i++) if (out[i] === undefined) out[i] = null;
      rows[rowNumber - 1] = out;
    });
    if (tooMany) return fail("too-many-cells", `The workbook has more than ${limits.maxCells} filled cells.`);
    sheets.push({ name: ws.name, rows });
  }
  // Card #1030 S3: only the two small parts the stamp needs, after scanZip passed the whole zip.
  return { ok: true, kind: "xlsx", sheets, stamp: readStamp(bytes) };
}

// ---------------------------------------------------------------------------------------------
// csv

function decode(bytes: Uint8Array, forced?: CsvEncoding): { text: string; encoding: CsvEncoding; bom: boolean } {
  const b = bytes;
  if (b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) return { text: new TextDecoder("utf-8").decode(b.subarray(3)), encoding: "utf-8", bom: true };
  if (b[0] === 0xff && b[1] === 0xfe) return { text: new TextDecoder("utf-16le").decode(b.subarray(2)), encoding: "utf-16le", bom: true };
  if (b[0] === 0xfe && b[1] === 0xff) return { text: new TextDecoder("utf-16be").decode(b.subarray(2)), encoding: "utf-16be", bom: true };
  if (forced) return { text: new TextDecoder(forced).decode(b), encoding: forced, bom: false };
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(b), encoding: "utf-8", bom: false };
  } catch {
    return { text: new TextDecoder("windows-1252").decode(b), encoding: "windows-1252", bom: false };
  }
}

const DELIMITERS = [",", ";", "\t"];

/** Per line (outside quotes), how often `delim` appears; first 20 lines. */
function delimiterCounts(text: string, delim: string): number[] {
  const counts: number[] = [];
  let n = 0;
  let quoted = false;
  for (let i = 0; i < text.length && counts.length < 20; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === delim) n++;
    else if (!quoted && (ch === "\n" || ch === "\r")) {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      counts.push(n);
      n = 0;
    }
  }
  if (counts.length < 20 && n > 0) counts.push(n);
  return counts;
}

function pickDelimiter(text: string): string {
  let best = ",";
  let bestScore = -1;
  for (const d of DELIMITERS) {
    const counts = delimiterCounts(text, d);
    if (counts.length === 0) continue;
    const freq = new Map<number, number>();
    for (const c of counts) if (c > 0) freq.set(c, (freq.get(c) ?? 0) + 1);
    let mode = 0;
    let modeLines = 0;
    for (const [c, k] of freq) if (k > modeLines || (k === modeLines && c > mode)) { mode = c; modeLines = k; }
    const score = modeLines * 1000 + mode;
    if (mode > 0 && score > bestScore) { best = d; bestScore = score; }
  }
  return best;
}

function firstLineEnding(text: string): CsvFormat["lineEnding"] {
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (!quoted && ch === "\r") return text[i + 1] === "\n" ? "\r\n" : "\r";
    else if (!quoted && ch === "\n") return "\n";
  }
  return "\r\n";
}

export function detectCsvFormat(bytes: Uint8Array, override: CsvOverride = {}): CsvFormat & { text: string } {
  const { text, encoding, bom } = decode(bytes, override.encoding);
  return {
    text,
    delimiter: override.delimiter ?? pickDelimiter(text),
    lineEnding: firstLineEnding(text),
    bom,
    encoding,
    trailingNewline: /[\r\n]$/.test(text),
  };
}

/** RFC 4180 parsing: quoted fields may hold the delimiter, "" for a quote, and line breaks. */
/** A CSV that can't be read as written: an open quote never closed, or text after a closing quote. */
export class CsvMalformedError extends Error {}
/** A CSV over the row or cell cap, found while parsing (parsing stops there). */
export class CsvLimitError extends Error {
  constructor(readonly code: "too-many-rows" | "too-many-cells", message: string) { super(message); }
}

/**
 * RFC 4180 parsing. Throws CsvMalformedError on an unclosed quote or a character other than a
 * delimiter or line break right after a closing quote, and CsvLimitError as soon as a cap is passed.
 */
export function parseCsv(text: string, delimiter: string, caps: { maxRows: number; maxCells: number } = { maxRows: Infinity, maxCells: Infinity }): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let closed = false; // just past a closing quote
  let cells = 0;
  let i = 0;
  let line = 1;
  const pushField = () => {
    row.push(field);
    field = "";
    closed = false;
    if (++cells > caps.maxCells) throw new CsvLimitError("too-many-cells", `The file has more than ${caps.maxCells} cells.`);
  };
  const endRow = () => {
    pushField();
    rows.push(row);
    row = [];
    if (rows.length > caps.maxRows) throw new CsvLimitError("too-many-rows", `The file has more than ${caps.maxRows} rows.`);
  };
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; closed = true; i++; continue;
      }
      if (ch === "\n") line++;
      field += ch; i++; continue;
    }
    if (ch === delimiter) { pushField(); i++; continue; }
    if (ch === "\r" || ch === "\n") {
      endRow();
      line++;
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    if (closed) throw new CsvMalformedError(`Line ${line} has text right after a closing quote.`);
    if (ch === '"' && field === "") { quoted = true; i++; continue; }
    field += ch; i++;
  }
  if (quoted) throw new CsvMalformedError(`A quote opened on line ${line} or earlier is never closed.`);
  if (field !== "" || closed || row.length > 0) endRow();
  return rows;
}

function readCsv(name: string, bytes: Uint8Array, limits: ReadLimits, override: CsvOverride): ReadResult {
  const { text, ...csv } = detectCsvFormat(bytes, override);
  let parsed: string[][];
  try {
    parsed = parseCsv(text, csv.delimiter, limits);
  } catch (e) {
    if (e instanceof CsvLimitError) return fail(e.code, e.message);
    if (e instanceof CsvMalformedError) return fail("corrupt", `The file is not a readable CSV file: ${e.message}`);
    throw e;
  }
  const rows: RawCell[][] = parsed.map((r) => r.map((f) => (f === "" ? null : f)));
  return { ok: true, kind: "csv", sheets: [{ name, rows }], csv };
}
