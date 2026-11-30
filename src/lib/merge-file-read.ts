// Card #611 slice 1: read an uploaded schedule file (.xlsx or .csv) into plain sheets of
// cells, for the merge matcher. Every size cap is applied before or while decoding: the
// upload's bytes first, then the real inflated size of the workbook's zip (counted while
// inflating, so a zip that understates its sizes is still caught), then sheets, rows and cells.
// Server-only: exceljs is loaded on demand.

import { Unzip, UnzipInflate } from "fflate";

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
  | { ok: true; kind: "xlsx"; sheets: RawSheet[] }
  | { ok: true; kind: "csv"; sheets: RawSheet[]; csv: CsvFormat }
  | { ok: false; code: ReadErrorCode; error: string };

const fail = (code: ReadErrorCode, error: string): ReadResult => ({ ok: false, code, error });
const isZip = (b: Uint8Array) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04;
const ext = (name: string) => (/\.([a-z0-9]+)$/i.exec(name.trim())?.[1] ?? "").toLowerCase();
const mb = (n: number) => `${Math.round((n / (1024 * 1024)) * 10) / 10} MB`;

export async function readScheduleFile(name: string, bytes: Uint8Array, limits: ReadLimits, csvOverride: CsvOverride = {}): Promise<ReadResult> {
  if (bytes.length > limits.maxBytes) return fail("too-large", `The file is ${mb(bytes.length)}; the limit is ${mb(limits.maxBytes)}.`);
  const e = ext(name);
  if (isZip(bytes)) return readXlsx(bytes, limits);
  if (e === "xlsx" || e === "xlsm") return fail("corrupt", "The file is not a readable Excel workbook.");
  if (e === "csv" || e === "txt") return readCsv(name, bytes, limits, csvOverride);
  return fail("unsupported-type", "Only .xlsx and .csv files can be merged.");
}

// ---------------------------------------------------------------------------------------------
// xlsx

type ZipScan = { ok: true } | { ok: false; code: "unzipped-too-large" | "macros" | "corrupt"; error: string };

/** Inflate every entry once, counting real bytes and stopping at the cap; refuse macros. */
export function scanZip(bytes: Uint8Array, maxUnzippedBytes: number): ZipScan {
  let total = 0;
  let over = false;
  let macros = false;
  let broken = false;
  try {
    const uz = new Unzip((file) => {
      if (/(^|\/)vbaProject\.bin$/i.test(file.name)) macros = true;
      file.ondata = (err, data) => {
        if (err) { broken = true; return; }
        total += data.length;
        if (total > maxUnzippedBytes && !over) {
          over = true;
          file.terminate();
        }
      };
      if (!macros) file.start();
    });
    uz.register(UnzipInflate);
    uz.push(bytes, true);
  } catch {
    broken = true;
  }
  if (macros) return { ok: false, code: "macros", error: "Workbooks with macros can't be merged. Save it as an .xlsx without macros." };
  if (over) return { ok: false, code: "unzipped-too-large", error: `The workbook unpacks to more than ${mb(maxUnzippedBytes)}.` };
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
  const scan = scanZip(bytes, limits.maxUnzippedBytes);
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
  return { ok: true, kind: "xlsx", sheets };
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
export function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  let i = 0;
  const endRow = () => { row.push(field); rows.push(row); row = []; field = ""; };
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i += 2; continue; }
        quoted = false; i++; continue;
      }
      field += ch; i++; continue;
    }
    if (ch === '"' && field === "") { quoted = true; i++; continue; }
    if (ch === delimiter) { row.push(field); field = ""; i++; continue; }
    if (ch === "\r" || ch === "\n") {
      endRow();
      i += ch === "\r" && text[i + 1] === "\n" ? 2 : 1;
      continue;
    }
    field += ch; i++;
  }
  if (field !== "" || row.length > 0) endRow();
  return rows;
}

function readCsv(name: string, bytes: Uint8Array, limits: ReadLimits, override: CsvOverride): ReadResult {
  const { text, ...csv } = detectCsvFormat(bytes, override);
  const parsed = parseCsv(text, csv.delimiter);
  if (parsed.length > limits.maxRows) return fail("too-many-rows", `The file has ${parsed.length} rows; the limit is ${limits.maxRows}.`);
  let cells = 0;
  for (const r of parsed) cells += r.length;
  if (cells > limits.maxCells) return fail("too-many-cells", `The file has more than ${limits.maxCells} cells.`);
  const rows: RawCell[][] = parsed.map((r) => r.map((f) => (f === "" ? null : f)));
  return { ok: true, kind: "csv", sheets: [{ name, rows }], csv };
}
