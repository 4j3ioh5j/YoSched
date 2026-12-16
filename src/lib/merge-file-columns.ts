/**
 * Card #1021: a named file remembers what its columns were answered as, and which of two date
 * columns holds the dates, on each "Show on schedule" (merge_file_columns). The next upload of the
 * same file asks only about a header it has not seen answered.
 *
 * Precedence, per header: this upload's own choice > the file's remembered answer > a saved layout
 * matching the file's exact headers > remembered names and automatic matching. A remembered answer
 * whose target was deleted since is skipped alone (the column is asked again).
 *
 * The date column is remembered as its header plus which of the sheet's date columns with that
 * header it is (0-based): two date columns usually share one header ("DATE"), so the header alone
 * cannot tell them apart. One date answer per file. The pure parts are tested without a database.
 */
import type { Prisma } from "@/generated/prisma/client";
import { advisoryXactLock } from "./advisory-lock";
import { normalizeHeader, type ColumnTarget, type SheetHeaders } from "./merge-file-match";
import { layoutTarget, type LayoutTargets } from "./merge-layouts";
import { MERGE_ALIAS_LOCK_KEY } from "./merge-store";

/** Remembered answers per file (columns and the date answer together). */
export const FILE_COLUMNS_MAX = 1000;
/** Longer headers are not remembered (the column is asked again next time). */
export const FILE_HEADER_MAX = 200;

export type StoredColumn = { role: string; normalized: string; target: unknown };
export type DateKey = { normalized: string; nth: number };
export type FileMemory = {
  columns: { header: string; normalized: string; target: ColumnTarget }[];
  date: (DateKey & { header: string }) | null;
};

/** The column targets the matcher uses: layout < the file's remembered answers < this upload. */
export function effectiveColumns(
  layout: Readonly<Record<string, ColumnTarget>> | null,
  stored: readonly StoredColumn[],
  upload: Readonly<Record<string, ColumnTarget>> | null,
  t: LayoutTargets,
): Record<string, ColumnTarget> | null {
  const out: Record<string, ColumnTarget> = { ...(layout ?? {}) };
  for (const r of stored) {
    if (r.role !== "column") continue;
    const c = layoutTarget(r.target, t);
    if (c) out[r.normalized] = c;
  }
  Object.assign(out, upload ?? {});
  return layout === null && Object.keys(out).length === 0 ? null : out;
}

/** Which date column `col` is: its header, and how many date columns with that header come before it. */
export function dateKeyOf(h: SheetHeaders, col: number): DateKey | null {
  if (!h.dateCols.includes(col)) return null;
  const normalized = normalizeHeader(h.headers[col] ?? "");
  const nth = h.dateCols.filter((c) => c < col && normalizeHeader(h.headers[c] ?? "") === normalized).length;
  return { normalized, nth };
}

const nthOf = (v: unknown): number | null => {
  const n = (v as { nth?: unknown } | null)?.nth;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
};
const validChoice = (h: SheetHeaders, chosen: Readonly<Record<string, number>> | undefined) =>
  chosen !== undefined && Object.prototype.hasOwnProperty.call(chosen, h.sheet) && h.dateCols.includes(chosen[h.sheet]);

/** The date column the file's memory gives each sheet that has two and none chosen by this upload
 *  (only where exactly one of them matches). The upload's own choice always wins. */
export function resolveDateCols(found: readonly SheetHeaders[], stored: readonly StoredColumn[], chosen?: Readonly<Record<string, number>>): Record<string, number> {
  const dates = stored.filter((r) => r.role === "date").map((r) => ({ normalized: r.normalized, nth: nthOf(r.target) })).filter((r) => r.nth !== null);
  const out: Record<string, number> = {};
  if (dates.length === 0) return out;
  for (const h of found) {
    if (h.headerRow < 0 || h.dateCols.length < 2 || validChoice(h, chosen)) continue;
    const hits = h.dateCols.filter((c) => {
      const k = dateKeyOf(h, c)!;
      return dates.some((d) => d.normalized === k.normalized && d.nth === k.nth);
    });
    if (hits.length === 1) out[h.sheet] = hits[0];
  }
  return out;
}

/** What a Show of this upload remembers: every column it answered (parsed, so only live targets),
 *  and its date choice when every sheet with two date columns says the same. `chosen` is the Show's
 *  EFFECTIVE choice per sheet (the upload's own plus those resolved from the file's memory, card
 *  #1022 W1): a sheet that answered alone must not overwrite the date another sheet resolves, and a
 *  sheet with two date columns and no choice at all means no agreement. */
export function memoryOf(
  raw: Readonly<Record<string, unknown>> | undefined,
  parsed: Readonly<Record<string, ColumnTarget>> | null,
  found: readonly SheetHeaders[],
  chosen: Readonly<Record<string, number>> | undefined,
): FileMemory {
  const columns: FileMemory["columns"] = [];
  const seen = new Set<string>();
  for (const header of Object.keys(raw ?? {})) {
    const normalized = normalizeHeader(header);
    const target = parsed?.[normalized];
    if (!normalized || !target || normalized.length > FILE_HEADER_MAX || seen.has(normalized)) continue;
    seen.add(normalized);
    columns.push({ header: header.trim().replace(/\s+/g, " ").slice(0, FILE_HEADER_MAX), normalized, target });
  }
  const asks = found.filter((h) => h.headerRow >= 0 && h.dateCols.length > 1);
  const keys = asks.filter((h) => validChoice(h, chosen)).map((h) => ({ k: dateKeyOf(h, chosen![h.sheet])!, header: h.headers[chosen![h.sheet]] ?? "" }));
  const agree = keys.length > 0 && keys.length === asks.length && keys.every((x) => x.k.normalized === keys[0].k.normalized && x.k.nth === keys[0].k.nth);
  const date = agree && keys[0].k.normalized.length <= FILE_HEADER_MAX
    ? { ...keys[0].k, header: keys[0].header.trim().replace(/\s+/g, " ").slice(0, FILE_HEADER_MAX) }
    : null;
  return { columns, date };
}

/** Writes a Show's memory for its file, in the Show's transaction (the file row is locked by then).
 *  At most FILE_COLUMNS_MAX rows per file: a new header past it is not remembered; known ones update. */
export async function rememberFileColumns(tx: Prisma.TransactionClient, fileId: string, m: FileMemory | undefined): Promise<void> {
  if (!m || (m.columns.length === 0 && !m.date)) return;
  // Card #1022 W2 (review #7293): a person answer is written under the name lock, so it never
  // interleaves with a Pairings change that forgets it (forgetPersonAnswers). Order: the file lock
  // (taken by the Show), then the name lock; no name-lock holder takes a file lock.
  if (m.columns.some((c) => c.target.kind === "staff")) await advisoryXactLock(tx, MERGE_ALIAS_LOCK_KEY);
  // One date answer per file: another header's date answer goes.
  if (m.date) await tx.mergeFileColumn.deleteMany({ where: { fileId, role: "date", normalized: { not: m.date.normalized } } });
  const have = await tx.mergeFileColumn.findMany({ where: { fileId }, select: { role: true, normalized: true } });
  const key = (role: string, n: string) => `${role}\u0000${n}`;
  const known = new Set(have.map((r) => key(r.role, r.normalized)));
  let room = FILE_COLUMNS_MAX - have.length;
  const put = async (role: "column" | "date", header: string, normalized: string, target: Prisma.InputJsonValue) => {
    if (!known.has(key(role, normalized))) {
      if (room <= 0) return;
      room--;
      known.add(key(role, normalized));
    }
    await tx.mergeFileColumn.upsert({
      where: { fileId_role_normalized: { fileId, role, normalized } },
      create: { fileId, role, header, normalized, target },
      update: { header, target },
    });
  };
  for (const c of m.columns) await put("column", c.header, c.normalized, c.target as Prisma.InputJsonValue);
  if (m.date) await put("date", m.date.header, m.date.normalized, { nth: m.date.nth });
}

/** Card #1022 W2: a change to what a name text means (Pairings, Settings › File merge other names)
 *  forgets every file's remembered person answer for a column with that header, so the next upload
 *  follows the new pairing (or asks). Other kinds of answer stay: a name pairing never yields them.
 *  Call inside the writer's transaction, holding MERGE_ALIAS_LOCK_KEY. */
export async function forgetPersonAnswers(tx: Prisma.TransactionClient, texts: readonly string[]): Promise<void> {
  const normalized = [...new Set(texts.map(normalizeHeader).filter((t) => t !== ""))];
  if (normalized.length === 0) return;
  await tx.mergeFileColumn.deleteMany({ where: { role: "column", normalized: { in: normalized }, target: { path: ["kind"], equals: "staff" } } });
}
