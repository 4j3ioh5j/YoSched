/**
 * Card #993 P3b (mockup M1b): "Reconcile the following discrepancies:". Every question the file asks
 * is one row, "Pair shift / staff / column "…" with ▾", and every row needs a choice ("Don't import"
 * is one) before Show. Every pairing is remembered, no checkbox, except what cannot be: Don't import
 * (P3c), a name that is also a header of the file, a column paired with anything but a person, and
 * the date column. Pure, so the rules are tested.
 */
import { MERGE_SKIP } from "@/lib/merge-skip";
import { groupUnmatched, isFileHeader, rememberedCodeFor, rememberedNameFor, type Unmatched } from "@/lib/merge-dialog-text";

/** As the matcher compares texts (normalizeHeader): case and spaces ignored. */
const norm = (t: string) => t.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();

export type Asked = {
  text: string;
  normalized: string;
};
export type ReconcileInput = {
  unknownCodes: readonly Asked[];
  unknownNames: readonly Asked[];
  unmatched: readonly Unmatched[];
  /** Sheets with more than one date column. */
  dateSheets: readonly { sheet: string }[];
};
export type ReconcileState = {
  codes: Readonly<Record<string, string>>;
  names: Readonly<Record<string, string>>;
  columns: Readonly<Record<string, unknown>>;
  dateCols: Readonly<Record<string, number>>;
};
export type Row =
  | { kind: "shift"; key: string; text: string; answered: boolean }
  | { kind: "staff"; key: string; text: string; answered: boolean }
  | { kind: "column"; key: string; text: string; sheets: string[]; answered: boolean }
  | { kind: "date"; key: string; text: string; answered: boolean };

/** The rows, in the mockup's order: shifts, staff, columns, then date columns. */
export function reconcileRows(q: ReconcileInput, s: ReconcileState): Row[] {
  return [
    ...q.unknownCodes.map((u): Row => ({ kind: "shift", key: u.normalized, text: u.text, answered: !!s.codes[u.normalized] })),
    ...q.unknownNames.map((u): Row => ({ kind: "staff", key: u.normalized, text: u.text, answered: !!s.names[u.normalized] })),
    ...groupUnmatched(q.unmatched).map((u): Row => ({ kind: "column", key: u.header, text: u.header, sheets: u.sheets, answered: s.columns[u.header] !== undefined && s.columns[u.header] !== "" })),
    ...q.dateSheets.map((d): Row => ({ kind: "date", key: d.sheet, text: d.sheet, answered: s.dateCols[d.sheet] !== undefined })),
  ];
}

export const rowsLeft = (rows: readonly Row[]) => rows.filter((r) => !r.answered).length;

export function leftText(left: number): string {
  return left === 0 ? "" : `Choose a pairing for each line above (${left} left).`;
}

export type Pairing = { kind: "code" | "name"; text: string; to: string; expect: string | null };
export type NotKept = "skip" | "header" | "not-person" | "no-permission";

/** Why a chosen row is not remembered (shown on it in gray), or null when it is. */
export function notKeptWhy(row: Row, s: ReconcileState, o: { mayRemember: boolean; headers: readonly { headers: readonly string[] }[] }): NotKept | null {
  if (!row.answered || row.kind === "date") return null;
  if (row.kind === "shift" || row.kind === "staff") {
    const v = (row.kind === "shift" ? s.codes : s.names)[row.key];
    if (v === MERGE_SKIP) return "skip";
    if (row.kind === "staff" && isFileHeader(o.headers, row.key)) return "header";
  } else {
    const t = s.columns[row.key] as { kind?: string } | undefined;
    if (t?.kind === "ignore") return "skip";
    if (t?.kind !== "staff") return "not-person";
  }
  return o.mayRemember ? null : "no-permission";
}

export const NOT_KEPT_TEXT: Record<NotKept, string> = {
  skip: "This merge only: Don't import is not remembered yet.",
  header: "This merge only: the name is also a column header of the file.",
  "not-person": "This merge only: save the columns as a layout to keep them.",
  "no-permission": "This merge only.",
};

/**
 * The pairings to remember now: every chosen one that is not remembered as that choice already.
 * `expect` is who the text is remembered for now (null: no one), so a changed pairing moves it,
 * and a list that changed meanwhile is refused (409) instead of overwritten.
 */
export function pairingsToRemember(
  q: ReconcileInput,
  s: ReconcileState,
  o: {
    mayRemember: boolean;
    headers: readonly { headers: readonly string[] }[];
    codeAliases: Readonly<Record<string, readonly string[]>> | undefined;
    staffAliases: Readonly<Record<string, readonly string[]>> | undefined;
  },
): Pairing[] {
  if (!o.mayRemember) return [];
  const out: Pairing[] = [];
  for (const row of reconcileRows(q, s)) {
    if (notKeptWhy(row, s, o) !== null || !row.answered) continue;
    if (row.kind === "shift") {
      const to = s.codes[row.key];
      const expect = rememberedCodeFor(o.codeAliases, row.key) ?? null;
      if (expect !== to) out.push({ kind: "code", text: row.text, to, expect });
    } else if (row.kind === "staff") {
      const to = s.names[row.key];
      const expect = rememberedNameFor(o.staffAliases, row.key) ?? null;
      if (expect !== to) out.push({ kind: "name", text: row.text, to, expect });
    } else if (row.kind === "column") {
      const to = (s.columns[row.key] as { staffId: string }).staffId;
      const expect = rememberedNameFor(o.staffAliases, norm(row.text)) ?? null;
      if (expect !== to) out.push({ kind: "name", text: row.text, to, expect });
    }
  }
  return out;
}
