/**
 * Card #993 P3b (mockup M1b): "Reconcile the following discrepancies:". Every question the file asks
 * is one row, "Pair shift / staff / column "…" with ▾", and every row needs a choice ("Don't import"
 * is one) before Show. Every pairing is remembered, no checkbox, except what cannot be: a name that
 * is also a header of the file, a column paired with anything but a person (Don't import included: it
 * lives in a saved layout), and the date column. P3c: a code's or a name's Don't import is remembered
 * too. Card #1011: two columns of one sheet paired with the same target are both marked, and count as
 * not answered. Pure, so the rules are tested.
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
  /** Card #1011 (review #7115 W2): per header the last compare refused as "duplicate", the choices of
   *  the column rows of its sheets at that compare (sheetChoicesKey). The verdict holds while they hold. */
  dupAt?: Readonly<Record<string, string>>;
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
  | { kind: "column"; key: string; text: string; sheets: string[]; answered: boolean; conflict?: "staff" | "column" }
  | { kind: "date"; key: string; text: string; answered: boolean };

/** Card #993 P3b: what the file asks, from the Merge dialog's kept copy of the last review (card #1018
 *  L2b: moved here so the dialog, the Discrepancies window and merge-discrepancies share it). */
export type KeptQuestions = {
  unknownCodes?: readonly Asked[];
  unknownNames?: readonly Asked[];
  unmatched: readonly Unmatched[];
  headers: readonly { sheet: string; dateCols: readonly number[] }[];
  dupAt?: Readonly<Record<string, string>>;
  /** Card #1021: the sheets whose date column the server took from the file's memory (not asked). */
  resolvedDateCols?: Readonly<Record<string, number>>;
};
export function reconcileQ(k: KeptQuestions): ReconcileInput {
  const resolved = (sheet: string) => k.resolvedDateCols !== undefined && Object.prototype.hasOwnProperty.call(k.resolvedDateCols, sheet);
  return { unknownCodes: k.unknownCodes ?? [], unknownNames: k.unknownNames ?? [], unmatched: k.unmatched, dateSheets: k.headers.filter((h) => h.dateCols.length > 1 && !resolved(h.sheet)), dupAt: k.dupAt };
}

/** A column choice's target ("" for none or Don't import, which never clash). */
function targetKey(v: unknown): string {
  const t = v as { kind?: string; staffId?: string; shiftTypeId?: string; aggId?: string; countId?: string } | undefined;
  if (!t || typeof t !== "object" || !t.kind || t.kind === "ignore") return "";
  return `${t.kind}:${t.staffId ?? t.shiftTypeId ?? t.aggId ?? t.countId ?? ""}`;
}

/** Card #1011 (W2): the choices of every column row sharing a sheet with `header`, as one key. */
export function sheetChoicesKey(unmatched: readonly Unmatched[], header: string, columns: Readonly<Record<string, unknown>>): string {
  const groups = groupUnmatched(unmatched);
  const mine = new Set(groups.find((g) => g.header === header)?.sheets ?? []);
  const peers = groups.filter((g) => g.sheets.some((x) => mine.has(x))).map((g) => g.header).sort();
  return JSON.stringify(peers.map((h) => [h, columns[h] ?? null]));
}

/** Card #1011: after a compare, the headers the server refused as "duplicate", each with the key of
 *  its sheets' column choices as sent to that compare. Only `fresh` (this compare's own rows) carries
 *  verdicts: a kept row's reason is from an older compare (review #7123). The key covers `all` rows. */
export function duplicateVerdicts(fresh: readonly Unmatched[], all: readonly Unmatched[], sentColumns: Readonly<Record<string, unknown>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const u of fresh) if (u.reason === "duplicate" && !(u.header in out)) out[u.header] = sheetChoicesKey(all, u.header, sentColumns);
  return out;
}

/** The rows, in the mockup's order: shifts, staff, columns, then date columns. */
export function reconcileRows(q: ReconcileInput, s: ReconcileState): Row[] {
  const cols = groupUnmatched(q.unmatched);
  // Card #1011 (W1): two column rows clash only when they share a sheet (Jan "First" and Feb
  // "Second" may both be AA).
  const clash = new Set<string>();
  for (const a of cols) for (const b of cols) {
    if (a.header >= b.header) continue;
    const k = targetKey(s.columns[a.header]);
    if (k !== "" && k === targetKey(s.columns[b.header]) && a.sheets.some((x) => b.sheets.includes(x))) { clash.add(a.header); clash.add(b.header); }
  }
  return [
    ...q.unknownCodes.map((u): Row => ({ kind: "shift", key: u.normalized, text: u.text, answered: !!s.codes[u.normalized] })),
    ...q.unknownNames.map((u): Row => ({ kind: "staff", key: u.normalized, text: u.text, answered: !!s.names[u.normalized] })),
    ...cols.map((u): Row => {
      const chosen = s.columns[u.header] !== undefined && s.columns[u.header] !== "";
      // The server's verdict holds while no column choice of its sheets changed since that compare (W2).
      const server = chosen && q.dupAt?.[u.header] !== undefined && q.dupAt[u.header] === sheetChoicesKey(q.unmatched, u.header, s.columns);
      const conflict = chosen && (clash.has(u.header) || server) ? ((s.columns[u.header] as { kind?: string }).kind === "staff" ? "staff" as const : "column" as const) : undefined;
      return { kind: "column", key: u.header, text: u.header, sheets: u.sheets, answered: chosen && !conflict, ...(conflict ? { conflict } : {}) };
    }),
    ...q.dateSheets.map((d): Row => ({ kind: "date", key: d.sheet, text: d.sheet, answered: s.dateCols[d.sheet] !== undefined })),
  ];
}

export const rowsLeft = (rows: readonly Row[]) => rows.filter((r) => !r.answered).length;

export function leftText(left: number): string {
  return left === 0 ? "" : `Choose a pairing for each line above (${left} left).`;
}

/** Card #1011: the line under the rows: a clash first, else how many are left. */
export function footerText(rows: readonly Row[]): string {
  if (rows.some((r) => r.kind === "column" && r.conflict)) return "Two columns are paired with the same thing (marked above).";
  return leftText(rowsLeft(rows));
}

/** Card #1011: what a clashing column row says. */
export function conflictText(c: "staff" | "column"): string {
  return `Another column of this file is paired with the same ${c === "staff" ? "person" : "column"}: choose another for one of them.`;
}

export type Pairing = { kind: "code" | "name"; text: string; to: string; expect: string | null };
export type NotKept = "skip" | "header" | "not-person" | "no-permission";

/** Why a chosen row is not remembered (shown on it in gray), or null when it is. Card #1021: a
 *  server that `remembersColumns` keeps every column answer for the named file on Show. */
export function notKeptWhy(row: Row, s: ReconcileState, o: { mayRemember: boolean; headers: readonly { headers: readonly string[] }[]; remembersColumns?: boolean }): NotKept | null {
  if (!row.answered || row.kind === "date") return null;
  if (row.kind === "shift" || row.kind === "staff") {
    // P3c: Don't import is remembered as any pairing is (a header name is read as the column either way).
    if (row.kind === "staff" && isFileHeader(o.headers, row.key)) return "header";
  } else if (o.remembersColumns !== true) {
    const t = s.columns[row.key] as { kind?: string } | undefined;
    if (t?.kind === "ignore") return "skip";
    if (t?.kind !== "staff") return "not-person";
  }
  return o.mayRemember ? null : "no-permission";
}

export const NOT_KEPT_TEXT: Record<NotKept, string> = {
  skip: "This import only: save the columns as a layout to keep them.",
  header: "This import only: the name is also a column header of the file.",
  "not-person": "This import only: save the columns as a layout to keep them.",
  "no-permission": "This import only.",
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
    /** P3c: texts remembered as Don't import (normalized); absent from an older server. */
    skipTexts?: { codes: readonly string[]; names: readonly string[] };
    /** Card #1021: the server keeps the file's column answers itself. */
    remembersColumns?: boolean;
  },
): Pairing[] {
  const skipped = (list: readonly string[] | undefined, key: string) => (list?.includes(key) ? MERGE_SKIP : null);
  if (!o.mayRemember) return [];
  const out: Pairing[] = [];
  for (const row of reconcileRows(q, s)) {
    if (notKeptWhy(row, s, o) !== null || !row.answered) continue;
    if (row.kind === "shift") {
      const to = s.codes[row.key];
      const expect = rememberedCodeFor(o.codeAliases, row.key) ?? skipped(o.skipTexts?.codes, row.key);
      if (expect !== to) out.push({ kind: "code", text: row.text, to, expect });
    } else if (row.kind === "staff") {
      const to = s.names[row.key];
      const expect = rememberedNameFor(o.staffAliases, row.key) ?? skipped(o.skipTexts?.names, row.key);
      if (expect !== to) out.push({ kind: "name", text: row.text, to, expect });
    } else if (row.kind === "column") {
      // Card #1021: only a column paired with a person becomes a name; the file keeps the rest.
      const t = s.columns[row.key] as { kind?: string; staffId?: string };
      if (t.kind !== "staff" || !t.staffId) continue;
      const to = t.staffId;
      const expect = rememberedNameFor(o.staffAliases, norm(row.text)) ?? skipped(o.skipTexts?.names, norm(row.text));
      if (expect !== to) out.push({ kind: "name", text: row.text, to, expect });
    }
  }
  return out;
}

/** Card #993 P3c-2: a text whose pairing the Pairings list may have changed (normalized as the matcher). */
export type ChangedPairing = { kind: "code" | "name"; normalized: string };

/**
 * Card #993 P3c-2 (review #7143 W1): after the Pairings list changed some pairings, forget what the
 * open "Merge with a file" holds about exactly those texts: this upload's own choice (it would beat
 * the remembered pairing), its question (the server now reads the text, or asks again on the next
 * compare: Show compares first), a column paired with a person by that name, and the review's copy
 * of what is remembered (else remembering compares against a stale owner). Every other choice stays.
 */
export function forgetChangedPairings<
  K extends {
    unmatched: readonly Unmatched[];
    unknownCodes?: readonly Asked[];
    unknownNames?: readonly Asked[];
    hiddenNames?: readonly Asked[];
    codeAliases?: Readonly<Record<string, readonly string[]>>;
    staffAliases?: Readonly<Record<string, readonly string[]>>;
    skipTexts?: { codes: readonly string[]; names: readonly string[] };
    dupAt?: Readonly<Record<string, string>>;
  },
>(
  s: { codes: Readonly<Record<string, string>>; names: Readonly<Record<string, string>>; columns: Readonly<Record<string, unknown>> },
  kept: K | null,
  changed: readonly ChangedPairing[],
): { codes: Record<string, string>; names: Record<string, string>; columns: Record<string, unknown>; kept: K | null } {
  if (changed.length === 0) return { codes: s.codes as Record<string, string>, names: s.names as Record<string, string>, columns: s.columns as Record<string, unknown>, kept };
  const cs = new Set(changed.filter((c) => c.kind === "code").map((c) => norm(c.normalized)));
  const ns = new Set(changed.filter((c) => c.kind === "name").map((c) => norm(c.normalized)));
  const without = (r: Readonly<Record<string, string>>, gone: Set<string>) => Object.fromEntries(Object.entries(r).filter(([k]) => !gone.has(norm(k))));
  const staffColumn = (h: string) => ns.has(norm(h)) && (s.columns[h] as { kind?: string } | undefined)?.kind === "staff";
  const columns = Object.fromEntries(Object.entries(s.columns).filter(([h]) => !staffColumn(h)));
  if (!kept) return { codes: without(s.codes, cs), names: without(s.names, ns), columns, kept };
  // Review #7150 W1: what a changed name leaves of the column rows (headers; a header may be on several sheets).
  const choice = (h: string) => s.columns[h] as { kind?: string } | "" | undefined;
  const otherChoice = (h: string) => { const c = choice(h); return c !== undefined && c !== "" && c.kind !== "staff"; };
  const noChoice = (h: string) => { const c = choice(h); return c === undefined || c === ""; };
  const goneRows = new Set<string>();
  const staleVerdict = new Set<string>();
  if (ns.size > 0) for (const u of kept.unmatched) {
    if (otherChoice(u.header)) continue;
    staleVerdict.add(u.header);
    if (staffColumn(u.header) || (noChoice(u.header) && (ns.has(norm(u.header)) || u.reason === "duplicate"))) goneRows.add(u.header);
  }
  const asked = <T extends Asked>(list: readonly T[] | undefined, gone: Set<string>) => list?.filter((u) => !gone.has(norm(u.normalized)));
  const aliases = (m: Readonly<Record<string, readonly string[]>> | undefined, gone: Set<string>) =>
    m && Object.fromEntries(Object.entries(m).map(([id, list]) => [id, list.filter((a) => !gone.has(norm(a)))]));
  return {
    codes: without(s.codes, cs),
    names: without(s.names, ns),
    columns,
    kept: {
      ...kept,
      unmatched: kept.unmatched.filter((u) => !goneRows.has(u.header)),
      unknownCodes: asked(kept.unknownCodes, cs),
      unknownNames: asked(kept.unknownNames, ns),
      hiddenNames: asked(kept.hiddenNames, ns),
      codeAliases: aliases(kept.codeAliases, cs),
      staffAliases: aliases(kept.staffAliases, ns),
      skipTexts: kept.skipTexts && { codes: kept.skipTexts.codes.filter((t) => !cs.has(norm(t))), names: kept.skipTexts.names.filter((t) => !ns.has(norm(t))) },
      dupAt: kept.dupAt && Object.fromEntries(Object.entries(kept.dupAt).filter(([h]) => !staleVerdict.has(h))),
    },
  };
}
