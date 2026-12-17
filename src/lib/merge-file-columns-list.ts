/**
 * Card #1018 L3b: the Pairings dialog's Columns section. Each named file's remembered column answers
 * and date column (card #1021, merge_file_columns), listed with what each is read as, and removed with
 * the dialog's Save: all or none, together with the Shifts and Staff changes of the same Save.
 *
 * Lock order (review #7416 W1): the merge_files rows (lockMergeFiles, order (b) of every merge route),
 * then the code lock, then the name lock, all taken BEFORE any column row is read for the check or
 * deleted. A name writer (Settings, Pairings) holds the name lock while forgetPersonAnswers deletes
 * column rows; taking the row locks first here would wait on it the other way round.
 */
import type { Prisma } from "@/generated/prisma/client";
import { advisoryXactLock } from "./advisory-lock";
import { layoutTarget, type LayoutTargets } from "./merge-layouts";
import { MERGE_ALIAS_LOCK_KEY, MERGE_CODE_ALIAS_LOCK_KEY } from "./merge-store";
import { lockMergeFiles } from "./merge-rejections";
import { setPairings, type Actor, type PairingChange, type PairingKey } from "./merge-pairing";

type Tx = Prisma.TransactionClient;

export const COLUMN_ROLE_DATE = "date";
/** At most this many column rows removed by one Save. */
export const COLUMN_REMOVALS_MAX = 1000;
export const COLUMN_GONE = "(deleted: asked again)";

export type ColumnLabels = {
  staff: ReadonlyMap<string, string>;
  shift: ReadonlyMap<string, string>;
  agg: ReadonlyMap<string, string>;
  count: ReadonlyMap<string, string>;
};
export type FileColumnRow = {
  id: string; role: "column" | "date"; header: string; normalized: string;
  /** The date row: which date column with this header (0-based). */
  nth?: number;
  answer: string; gone: boolean; updatedAt: string;
};
export type FileColumns = { id: string; name: string; columns: FileColumnRow[] };

/** "1st", "2nd", "3rd", "4th", … for a 0-based index. */
export function ordinal(i: number): string {
  const n = i + 1;
  const t = n % 100;
  const s = t >= 11 && t <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${s}`;
}

const nthOf = (v: unknown): number | null => {
  const n = (v as { nth?: unknown } | null)?.nth;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 ? n : null;
};

/** What one remembered row is read as, in words; null when its target is gone (asked again). */
export function columnAnswer(role: string, target: unknown, header: string, labels: ColumnLabels, t: LayoutTargets): string | null {
  if (role === COLUMN_ROLE_DATE) {
    const n = nthOf(target);
    return n === null ? null : `Dates (the ${ordinal(n)} "${header}" column)`;
  }
  const c = layoutTarget(target, t);
  if (!c) return null;
  switch (c.kind) {
    case "ignore": return "Don't import";
    case "staff": return labels.staff.get(c.staffId) ?? null;
    case "ded": return labels.shift.get(c.shiftTypeId) ?? null;
    case "agg": return labels.agg.get(c.aggId) ?? null;
    case "count": return labels.count.get(c.countId) ?? null;
  }
}

type Row = { id: string; fileId: string; role: string; header: string; normalized: string; target: unknown; updatedAt: Date };

/** Pure: the files that remember something, by name; each one's date row first, then its columns by header. */
export function shapeFileColumns(
  files: readonly { id: string; name: string }[], rows: readonly Row[], labels: ColumnLabels, t: LayoutTargets,
): FileColumns[] {
  const byFile = new Map<string, Row[]>();
  for (const r of rows) if (r.role === "column" || r.role === COLUMN_ROLE_DATE) byFile.set(r.fileId, [...(byFile.get(r.fileId) ?? []), r]);
  const out: FileColumns[] = [];
  for (const f of files) {
    const rs = byFile.get(f.id);
    if (!rs?.length) continue;
    const sorted = [...rs].sort((a, b) => (a.role === b.role ? a.header.localeCompare(b.header) || a.normalized.localeCompare(b.normalized) : a.role === COLUMN_ROLE_DATE ? -1 : 1));
    out.push({
      id: f.id, name: f.name,
      columns: sorted.map((r) => {
        const answer = columnAnswer(r.role, r.target, r.header, labels, t);
        const nth = r.role === COLUMN_ROLE_DATE ? nthOf(r.target) : null;
        return {
          id: r.id, role: r.role as "column" | "date", header: r.header, normalized: r.normalized,
          ...(nth !== null ? { nth } : {}),
          answer: answer ?? COLUMN_GONE, gone: answer === null, updatedAt: r.updatedAt.toISOString(),
        };
      }),
    });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Every file's remembered columns, as the Pairings list shows them. Reads only: call it in the list's
 *  read-only transaction so it sees the same moment as the pairings. */
export async function listFileColumns(tx: Tx): Promise<FileColumns[]> {
  const [files, rows, staff, shifts, aggs, counts] = await Promise.all([
    tx.mergeFile.findMany({ select: { id: true, name: true } }),
    tx.mergeFileColumn.findMany({ select: { id: true, fileId: true, role: true, header: true, normalized: true, target: true, updatedAt: true } }),
    tx.staff.findMany({ select: { id: true, initials: true } }),
    tx.shiftType.findMany({ where: { dedicatedColumn: true }, select: { id: true, code: true } }),
    tx.printAggregateColumn.findMany({ select: { id: true, label: true } }),
    tx.countColumn.findMany({ select: { id: true, label: true } }),
  ]);
  const labels: ColumnLabels = {
    staff: new Map(staff.map((s) => [s.id, s.initials])),
    shift: new Map(shifts.map((s) => [s.id, s.code])),
    agg: new Map(aggs.map((a) => [a.id, a.label])),
    count: new Map(counts.map((c) => [c.id, c.label])),
  };
  const t: LayoutTargets = { staffIds: staff.map((s) => s.id), dedIds: shifts.map((s) => s.id), aggIds: aggs.map((a) => a.id), countIds: counts.map((c) => c.id) };
  return shapeFileColumns(files, rows, labels, t);
}

export type ColumnRemoval = { id: string; updatedAt: string };

/** The `columns` of a Save: 1..COLUMN_REMOVALS_MAX rows, each its id and the updatedAt the page loaded. */
export function parseColumnRemovals(raw: unknown): { ok: true; columns: ColumnRemoval[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) return { ok: false, error: "Send a list of columns to remove." };
  if (raw.length === 0) return { ok: false, error: "There is nothing to save." };
  if (raw.length > COLUMN_REMOVALS_MAX) return { ok: false, error: `Remove at most ${COLUMN_REMOVALS_MAX} columns at once.` };
  const seen = new Set<string>();
  const out: ColumnRemoval[] = [];
  for (const item of raw) {
    const c = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>) : null;
    if (!c || typeof c.id !== "string" || !c.id || c.id.length > 64) return { ok: false, error: "Reload the page and try again (a column was not named)." };
    if (typeof c.updatedAt !== "string" || Number.isNaN(new Date(c.updatedAt).getTime())) return { ok: false, error: "Reload the page and try again (the page did not say what it loaded)." };
    if (seen.has(c.id)) return { ok: false, error: "The same column is removed twice." };
    seen.add(c.id);
    out.push({ id: c.id, updatedAt: c.updatedAt });
  }
  return { ok: true, columns: out };
}

/** A column row is gone or changed since the page loaded it: nothing was saved. */
export class ColumnsStale extends Error {
  constructor(readonly ids: string[]) { super("stale columns"); }
}

/**
 * Card #1018 L3b: one Save of the Pairings dialog that removes remembered columns, with its pairing
 * changes (may be none), all or none; call inside ONE transaction. Locks first (file rows, then code,
 * then name: review #7416 W1), then every column row is checked against what the page loaded (gone, or
 * updatedAt moved → ColumnsStale naming them all, before anything is written), the rows are deleted,
 * and then the pairing changes go through setPairings (its own checks; it takes the same locks again).
 */
export async function saveColumnsAndPairings(tx: Tx, columns: readonly ColumnRemoval[], changes: readonly PairingChange[], actor: Actor): Promise<{ columns: string[]; pairings: PairingKey[] }> {
  const ids = columns.map((c) => c.id);
  // Which files to lock: read before the lock, checked again under it (a row moved to another file can't
  // happen: fileId never changes; a row deleted meanwhile is caught by the check below).
  const pre = await tx.mergeFileColumn.findMany({ where: { id: { in: ids } }, select: { fileId: true } });
  await lockMergeFiles(tx, pre.map((r) => r.fileId));
  if (changes.some((c) => c.kind === "code")) await advisoryXactLock(tx, MERGE_CODE_ALIAS_LOCK_KEY);
  await advisoryXactLock(tx, MERGE_ALIAS_LOCK_KEY);
  const rows = await tx.mergeFileColumn.findMany({ where: { id: { in: ids } }, select: { id: true, updatedAt: true } });
  const at = new Map(rows.map((r) => [r.id, r.updatedAt.getTime()]));
  const stale = columns.filter((c) => at.get(c.id) !== new Date(c.updatedAt).getTime()).map((c) => c.id);
  if (stale.length) throw new ColumnsStale(stale);
  await tx.mergeFileColumn.deleteMany({ where: { id: { in: ids } } });
  const pairings = changes.length ? await setPairings(tx, changes, actor) : [];
  return { columns: ids, pairings };
}
