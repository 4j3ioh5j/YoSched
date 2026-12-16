/**
 * Card #611 slice 3: saved column layouts for the schedule-file merge, and the other header
 * names a person's column may carry. Pure: no database. Targets are ids, never codes or
 * initials, so renaming a shift or a person never re-points a saved layout; a target that is
 * later deleted is skipped by the matcher ("used first, while its target still exists").
 */
import { normalizeHeader, type ColumnTarget } from "./merge-file-match";
import type { CsvEncoding } from "./merge-file-read";

export const LAYOUT_NAME_MAX = 80;
export const LAYOUT_COLUMNS_MAX = 400;
export const ALIAS_MAX = 60;
export const ALIASES_PER_PERSON_MAX = 10;
/** Card #629 slice 2: other names one shift type may have ("PREOP" for PRE). */
export const CODE_ALIASES_PER_SHIFT_MAX = 50;
export const CSV_DELIMITERS = [",", ";", "\t", "|"] as const;
export const CSV_ENCODINGS: readonly CsvEncoding[] = ["utf-8", "utf-16le", "utf-16be", "windows-1252"];

/** The ids a layout may point at, as they are now. */
export type LayoutTargets = { staffIds: readonly string[]; dedIds: readonly string[]; aggIds: readonly string[]; countIds: readonly string[] };

export type LayoutInput = {
  name: string;
  headerSignature: string;
  columns: Record<string, ColumnTarget>;
  dateCol: number | null;
  csvDelimiter: string | null;
  csvEncoding: CsvEncoding | null;
};

/** The same set of headers in any order, case or spacing gives the same signature. */
export function headerSignature(headers: readonly string[]): string {
  return [...new Set(headers.map(normalizeHeader).filter(Boolean))].sort().join("\u001f");
}

type Result<T> = { ok: true; value: T } | { ok: false; error: string };
const bad = (error: string) => ({ ok: false as const, error });

/** One stored column target, while what it points at still exists (null otherwise). */
export function layoutTarget(v: unknown, t: LayoutTargets): ColumnTarget | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const id = (k: string, list: readonly string[]) => (typeof o[k] === "string" && list.includes(o[k] as string) ? (o[k] as string) : null);
  switch (o.kind) {
    case "ignore": return { kind: "ignore" };
    case "staff": { const x = id("staffId", t.staffIds); return x ? { kind: "staff", staffId: x } : null; }
    case "ded": { const x = id("shiftTypeId", t.dedIds); return x ? { kind: "ded", shiftTypeId: x } : null; }
    case "agg": { const x = id("aggId", t.aggIds); return x ? { kind: "agg", aggId: x } : null; }
    case "count": { const x = id("countId", t.countIds); return x ? { kind: "count", countId: x } : null; }
    default: return null;
  }
}

const targetKey = (c: ColumnTarget): string | null => {
  switch (c.kind) {
    case "staff": return `staff:${c.staffId}`;
    case "ded": return `ded:${c.shiftTypeId}`;
    case "agg": return `agg:${c.aggId}`;
    case "count": return `count:${c.countId}`;
    case "ignore": return null;
  }
};

/** A layout save: `headers` are the file's header row it was made from (for the signature). */
export function parseLayout(body: unknown, t: LayoutTargets): Result<LayoutInput> {
  if (!body || typeof body !== "object") return bad("Send the layout.");
  const b = body as Record<string, unknown>;
  const name = typeof b.name === "string" ? b.name.trim().replace(/\s+/g, " ") : "";
  if (!name) return bad("Give the layout a name.");
  if (name.length > LAYOUT_NAME_MAX) return bad(`Use at most ${LAYOUT_NAME_MAX} characters for the layout's name.`);
  if (!Array.isArray(b.headers) || !b.headers.every((h) => typeof h === "string") || b.headers.length > LAYOUT_COLUMNS_MAX) {
    return bad("The layout's headers are missing.");
  }
  if (!b.columns || typeof b.columns !== "object" || Array.isArray(b.columns)) return bad("The layout's columns are missing.");
  const entries = Object.entries(b.columns as Record<string, unknown>);
  if (entries.length === 0) return bad("A layout needs at least one column.");
  if (entries.length > LAYOUT_COLUMNS_MAX) return bad(`A layout holds at most ${LAYOUT_COLUMNS_MAX} columns.`);
  const columns: Record<string, ColumnTarget> = {};
  const used = new Set<string>();
  for (const [raw, v] of entries) {
    const key = normalizeHeader(raw);
    if (!key) return bad("A column in the layout has no header.");
    if (key in columns) return bad(`Two columns in the layout are both "${key}".`);
    const c = layoutTarget(v, t);
    if (!c) return bad(`The column "${key}" points at something YoSched no longer has. Reload and choose again.`);
    const k = targetKey(c);
    if (k) {
      if (used.has(k)) return bad(`Two columns in the layout point at the same ${c.kind === "staff" ? "person" : "column"}.`);
      used.add(k);
    }
    columns[key] = c;
  }
  const dateCol = b.dateCol === null || b.dateCol === undefined ? null : b.dateCol;
  if (dateCol !== null && !(typeof dateCol === "number" && Number.isInteger(dateCol) && dateCol >= 0 && dateCol < LAYOUT_COLUMNS_MAX)) {
    return bad("The layout's date column is not valid.");
  }
  const csvDelimiter = b.csvDelimiter ?? null;
  if (csvDelimiter !== null && !(CSV_DELIMITERS as readonly unknown[]).includes(csvDelimiter)) return bad("Choose a CSV delimiter from the list.");
  const csvEncoding = b.csvEncoding ?? null;
  if (csvEncoding !== null && !(CSV_ENCODINGS as readonly unknown[]).includes(csvEncoding)) return bad("Choose a CSV encoding from the list.");
  return {
    ok: true,
    value: { name, headerSignature: headerSignature(b.headers as string[]), columns, dateCol, csvDelimiter: csvDelimiter as string | null, csvEncoding: csvEncoding as CsvEncoding | null },
  };
}

/** The one saved layout made from these headers; none when no layout or two layouts match. */
export function findLayout<L extends { headerSignature: string }>(layouts: readonly L[], headers: readonly string[]): L | null {
  const sig = headerSignature(headers);
  const hits = layouts.filter((l) => l.headerSignature === sig);
  return hits.length === 1 ? hits[0] : null;
}

/** A person's other header names. Another person's initials, name or other name is refused:
 *  the matcher would flag the header as ambiguous, so it could never match. */
export function parseAliases(
  staffId: string,
  aliases: readonly unknown[],
  people: readonly { id: string; initials: string; name: string; aliases: readonly string[] }[],
  /** Card #628: the file's own column headers (dedicated codes, list and count labels, date and
   *  day headers). A person's other name equal to one would make that header ambiguous (review #3753). */
  headers: readonly string[] = [],
): Result<string[]> {
  if (!people.some((p) => p.id === staffId)) return bad("That person is no longer on the staff list. Reload and try again.");
  const columnNames = new Set(headers.map(normalizeHeader));
  if (!Array.isArray(aliases)) return bad("Send a list of names.");
  const taken = new Map<string, string>();
  for (const p of people) {
    if (p.id === staffId) continue;
    for (const n of [p.initials, p.name, ...p.aliases]) taken.set(normalizeHeader(n), p.initials);
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const a of aliases) {
    if (typeof a !== "string") return bad("Each other name is text.");
    const t = a.trim().replace(/\s+/g, " ");
    if (!t) continue;
    if (t.length > ALIAS_MAX) return bad(`Use at most ${ALIAS_MAX} characters for each other name.`);
    const key = normalizeHeader(t);
    if (seen.has(key)) continue;
    if (columnNames.has(key)) return bad(`"${t}" is the name of a column in the file. A person's other name must differ from it.`);
    const owner = taken.get(key);
    if (owner) return bad(`"${t}" already matches ${owner}. A header can match only one person.`);
    seen.add(key);
    out.push(t);
  }
  if (out.length > ALIASES_PER_PERSON_MAX) return bad(`A person can have at most ${ALIASES_PER_PERSON_MAX} other names.`);
  return { ok: true, value: out };
}

/** Card #629 slice 2: a shift type's other names, the texts a file may write for it. A real code
 *  (any case) is refused, since real codes always win; so is another shift type's other name, so
 *  one text means one shift everywhere. */
export function parseCodeAliases(
  shiftTypeId: string,
  aliases: readonly unknown[],
  types: readonly { id: string; code: string; aliases: readonly string[] }[],
): Result<string[]> {
  if (!types.some((t) => t.id === shiftTypeId)) return bad("That shift type no longer exists. Reload and try again.");
  if (!Array.isArray(aliases)) return bad("Send a list of codes.");
  const codes = new Map(types.map((t) => [normalizeHeader(t.code), t.code]));
  const taken = new Map<string, string>();
  for (const t of types) if (t.id !== shiftTypeId) for (const a of t.aliases) taken.set(normalizeHeader(a), t.code);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const a of aliases) {
    if (typeof a !== "string") return bad("Each other code is text.");
    const t = a.trim().replace(/\s+/g, " ");
    if (!t) continue;
    if (t.length > ALIAS_MAX) return bad(`Use at most ${ALIAS_MAX} characters for each other code.`);
    const key = normalizeHeader(t);
    if (seen.has(key)) continue;
    const real = codes.get(key);
    if (real !== undefined) return bad(`"${t}" is the shift code ${real} itself, which is always read as ${real}.`);
    const owner = taken.get(key);
    if (owner) return bad(`"${t}" is already another code for ${owner}. A code can mean only one shift.`);
    seen.add(key);
    out.push(t);
  }
  if (out.length > CODE_ALIASES_PER_SHIFT_MAX) return bad(`A shift type can have at most ${CODE_ALIASES_PER_SHIFT_MAX} other codes.`);
  return { ok: true, value: out };
}
