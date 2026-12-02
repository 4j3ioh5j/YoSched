/**
 * Card #648: what a file proposes for one person and day, as a tagged value with one canonical key.
 * A rejection is remembered against the key, so "the file says N" and "the file says nothing
 * (removes the cell)" never match each other, and an in-file conflict's option set ([D,N] and
 * [N,X]) is its own proposal. A blank file cell proposes nothing: it is never stored or rejected.
 */
import type { DiffRow, FileValue } from "./merge-file-diff";

export type Proposal =
  | { kind: "shift"; id: string }
  | { kind: "none" }
  | { kind: "options"; values: (string | null)[] };

const one = (v: FileValue): string | null => (v.kind === "shift" ? v.shiftTypeId : null);

/** The proposal of a difference row; null for a cell the file leaves blank. */
export function proposalOf(row: Pick<DiffRow, "class" | "file" | "fileOptions">): Proposal | null {
  if (row.class === "file-blank") return null;
  if (row.class === "in-file-conflict") {
    const values = [...new Set((row.fileOptions ?? []).map(one))];
    return values.length ? { kind: "options", values } : null;
  }
  if (!row.file) return null;
  return row.file.kind === "shift" ? { kind: "shift", id: row.file.shiftTypeId } : { kind: "none" };
}

/** "shift:<id>" | "none" | "options:<sorted values, none written '-'>". */
export function proposalKey(p: Proposal): string {
  if (p.kind === "shift") return `shift:${p.id}`;
  if (p.kind === "none") return "none";
  return `options:${[...new Set(p.values.map((v) => v ?? "-"))].sort().join(",")}`;
}

/** The key of a row's proposal, or null when it proposes nothing. */
export function rowProposalKey(row: Pick<DiffRow, "class" | "file" | "fileOptions">): string | null {
  const p = proposalOf(row);
  return p ? proposalKey(p) : null;
}
