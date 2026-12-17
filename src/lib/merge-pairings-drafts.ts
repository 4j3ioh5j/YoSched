/**
 * Card #1020 (Pairings Save/Cancel, mockup M1c rev 2): the Pairings dialog's changes wait on screen
 * until Save. Pure helpers, so the dialog's rules are tested without a browser.
 *
 * - A draft keeps the owner its row showed when the change was made (`expect`), never a newer one:
 *   Save then refuses a row someone else changed meanwhile, and a reload never quietly re-bases a draft.
 * - reconcileDrafts runs after every reload: a draft the list already shows is dropped (it was saved),
 *   one whose row still shows `expect` stays, any other is dropped and its row marked.
 * - SaveLedger (review #7304): every text a Save took or may have taken, for the dialog's whole life.
 *   Every close reports all of them, not only the last batch's, so the Merge dialog forgets its own
 *   choice for each. Review #7307: and every text someone else changed while the dialog was open (a
 *   409's rows, or any row a reload shows different from the load before it), since a 409 drops this
 *   dialog's change for that row and the Merge dialog's own choice for it is just as stale.
 */
import type { PairingKind, PairingRow } from "./merge-pairing";
import { forgetChangedPairings, type ChangedPairing } from "./merge-reconcile";

export type Draft = { kind: PairingKind; text: string; normalized: string; to: string | null; expect: string | null };
export type Drafts = ReadonlyMap<string, Draft>;

export const draftKey = (kind: PairingKind, normalized: string) => `${kind}|${normalized}`;

/** The drafts after a pick in a row's menu (`to`: an owner, MERGE_SKIP, or null for Remove). Picking
 *  what the row shows is no change. Returns a new map. */
export function draftAfterPick(drafts: Drafts, kind: PairingKind, row: PairingRow, to: string | null): Map<string, Draft> {
  const out = new Map(drafts);
  const k = draftKey(kind, row.normalized);
  if (to === row.to) out.delete(k);
  else out.set(k, { kind, text: row.text, normalized: row.normalized, to, expect: row.to });
  return out;
}

/** The changes one Save sends. */
export function batchOf(drafts: Drafts): { kind: PairingKind; text: string; to: string | null; expect: string | null }[] {
  return [...drafts.values()].map((d) => ({ kind: d.kind, text: d.text, to: d.to, expect: d.expect }));
}

/** Under the list, beside Save and Cancel. */
export function footText(n: number): string {
  return n === 0 ? "" : `${n} change${n === 1 ? "" : "s"} not saved yet`;
}

/** The drafts that still apply to a freshly loaded list, and the rows to mark as changed meanwhile. */
export function reconcileDrafts(drafts: Drafts, list: { codes: readonly PairingRow[]; names: readonly PairingRow[] }): { drafts: Map<string, Draft>; stale: string[] } {
  const rows = new Map<string, PairingRow>();
  for (const r of list.codes) rows.set(draftKey("code", r.normalized), r);
  for (const r of list.names) rows.set(draftKey("name", r.normalized), r);
  const out = new Map<string, Draft>();
  const stale: string[] = [];
  for (const [k, d] of drafts) {
    const r = rows.get(k);
    const now = r ? (r.conflict ? undefined : r.to) : null; // undefined: held by two people
    if (now === d.to) continue; // the list shows it: saved
    if (now === d.expect) out.set(k, d);
    else stale.push(k);
  }
  return { drafts: out, stale };
}

/**
 * Review #7304: the texts the Merge dialog must forget its own choices for when the Pairings dialog
 * closes. A batch is on its way from start() until settle(); "saved" or "unknown" (no answer: it may
 * have committed) keeps its texts for good; "refused" (400, 409, 404, 405: nothing was saved) drops
 * only that batch's in-flight entry. report() is every kept text plus every batch still on its way.
 */
export class SaveLedger {
  private taken = new Map<string, ChangedPairing>();
  private onTheWay = new Map<number, ChangedPairing[]>();
  private next = 0;
  /** What each row showed at the last load (owner, or two people), keyed kind|normalized; null before the first. */
  private shown: Map<string, string> | null = null;

  /** Review #7307: texts changed elsewhere (a 409 names them): reported for good. */
  changedElsewhere(texts: readonly ChangedPairing[]): void {
    for (const t of texts) this.taken.set(draftKey(t.kind, t.normalized), { kind: t.kind, normalized: t.normalized });
  }

  /** Review #7307: after each load. Every row that appeared, went, or shows another owner than at the
   *  load before counts as changed (the first load is the baseline). */
  seen(list: { codes: readonly PairingRow[]; names: readonly PairingRow[] }): void {
    const now = new Map<string, string>();
    const texts = new Map<string, ChangedPairing>();
    for (const [kind, rows] of [["code", list.codes], ["name", list.names]] as const) {
      for (const r of rows) {
        const k = draftKey(kind, r.normalized);
        now.set(k, r.conflict ? "\u0000two" : JSON.stringify(r.to));
        texts.set(k, { kind, normalized: r.normalized });
      }
    }
    const before = this.shown;
    this.shown = now;
    if (!before) return;
    const moved: ChangedPairing[] = [];
    for (const [k, v] of now) if (before.get(k) !== v) moved.push(texts.get(k)!);
    for (const k of before.keys()) {
      if (now.has(k)) continue;
      const bar = k.indexOf("|");
      moved.push({ kind: k.slice(0, bar) as PairingKind, normalized: k.slice(bar + 1) });
    }
    this.changedElsewhere(moved);
  }

  start(texts: readonly ChangedPairing[]): number {
    const token = ++this.next;
    this.onTheWay.set(token, [...texts]);
    return token;
  }

  settle(token: number, outcome: "saved" | "refused" | "unknown"): void {
    const texts = this.onTheWay.get(token);
    if (!texts) return;
    this.onTheWay.delete(token);
    if (outcome !== "refused") for (const t of texts) this.taken.set(draftKey(t.kind, t.normalized), t);
  }

  report(): ChangedPairing[] {
    const all = new Map(this.taken);
    for (const texts of this.onTheWay.values()) for (const t of texts) all.set(draftKey(t.kind, t.normalized), t);
    return [...all.values()];
  }
}

/**
 * Card #1023 (review #7311 W): a Save's reply, settled into the ledger. The body is read FIRST: until it
 * is, the batch stays on its way, so a close while a 409's body is still arriving reports the whole
 * batch (a 409's rows are always among the batch's). Then a 409's rows are recorded as changed elsewhere
 * (review #7307), and only then is the batch settled. A refusal whose body can't be read settles as
 * "unknown" (card #1024): it keeps the batch. Returns the body (null if unreadable) and the 409's rows.
 */
export async function settleReply(
  ledger: SaveLedger, token: number,
  res: { ok: boolean; status: number; json(): Promise<unknown> },
  refusedStatuses: readonly number[],
): Promise<{ body: { error?: string; stale?: unknown; refused?: { kind: PairingKind; normalized: string } } | null; stale: ChangedPairing[] }> {
  const read = await res.json().catch(() => null);
  // Card #1024 (review #7316 W): only a body that reads as an object makes a refusal known. One cut
  // off (or not JSON at all) may not be the server's answer: the batch counts as maybe saved.
  const body = (read && typeof read === "object" && !Array.isArray(read) ? read : null) as { error?: string; stale?: unknown; refused?: { kind: PairingKind; normalized: string } } | null;
  const raw = res.status === 409 && body && Array.isArray(body.stale) ? (body.stale as unknown[]) : [];
  const stale = raw.flatMap((x) => {
    const r = x as { kind?: unknown; normalized?: unknown } | null;
    return r && (r.kind === "code" || r.kind === "name") && typeof r.normalized === "string" ? [{ kind: r.kind, normalized: r.normalized } as ChangedPairing] : [];
  });
  ledger.changedElsewhere(stale);
  ledger.settle(token, res.ok ? "saved" : refusedStatuses.includes(res.status) && body ? "refused" : "unknown");
  return { body, stale };
}

/* ---- Card #1018 L3b: the Columns section (each file's remembered column and date answers). ---- */

/** A remembered column row as the list shows it (GET /pairing `files[].columns[]`). */
export type ColumnRowView = { id: string; role: "column" | "date"; header: string; normalized: string; updatedAt: string };
export type FileColumnsView = { id: string; name: string; columns: readonly ColumnRowView[] };
/** A Remove not saved yet: the row's id and the updatedAt it showed when Remove was pressed (never newer). */
export type ColumnDraft = { id: string; fileId: string; role: "column" | "date"; normalized: string; updatedAt: string };
export type ColumnDrafts = ReadonlyMap<string, ColumnDraft>;
/** What a Save removed (or may have): the Import dialog forgets its own answer for each (review #7416 W2). */
export type RemovedColumn = { role: "column" | "date"; normalized: string };

/** Remove (on) or Undo (off) for one row. Returns a new map. */
export function columnDraftAfter(drafts: ColumnDrafts, fileId: string, row: ColumnRowView, on: boolean): Map<string, ColumnDraft> {
  const out = new Map(drafts);
  if (on) out.set(row.id, { id: row.id, fileId, role: row.role, normalized: row.normalized, updatedAt: row.updatedAt });
  else out.delete(row.id);
  return out;
}

/** The `columns` one Save sends. */
export function columnBatchOf(drafts: ColumnDrafts): { id: string; updatedAt: string }[] {
  return [...drafts.values()].map((d) => ({ id: d.id, updatedAt: d.updatedAt }));
}

/** Where a Save goes: the Shifts/Staff-only Save keeps POST /pairings; any Remove of a column goes to the
 *  new route (an older server answers 404 there and saves nothing). */
export function saveRouteOf(columnDrafts: number): string {
  return columnDrafts > 0 ? "/api/settings/file-merge/pairings-columns" : "/api/settings/file-merge/pairings";
}

/** After a reload: a draft whose row is gone was saved (or removed elsewhere: either way it is gone); one
 *  whose row still shows the updatedAt it was made on stays; any other is dropped and its row marked. */
export function reconcileColumnDrafts(drafts: ColumnDrafts, files: readonly FileColumnsView[] | undefined): { drafts: Map<string, ColumnDraft>; stale: string[] } {
  const rows = new Map<string, ColumnRowView>();
  for (const f of files ?? []) for (const r of f.columns) rows.set(r.id, r);
  const out = new Map<string, ColumnDraft>();
  const stale: string[] = [];
  for (const [id, d] of drafts) {
    const r = rows.get(id);
    if (!r) continue;
    if (r.updatedAt === d.updatedAt) out.set(id, d);
    else stale.push(id);
  }
  return { drafts: out, stale };
}

/** How a Save's reply settles a ledger: saved, refused (a known refusal: nothing saved), or unknown. */
export function replyOutcome(res: { ok: boolean; status: number }, body: unknown, refusedStatuses: readonly number[]): "saved" | "refused" | "unknown" {
  return res.ok ? "saved" : refusedStatuses.includes(res.status) && body ? "refused" : "unknown";
}

/** As SaveLedger, for column removals: every row a Save removed or may have removed, for the dialog's life,
 *  and (review #7420 W2) every row someone else changed meanwhile: a 409's rows and any row a reload shows
 *  added, changed or gone since the load before (the first load is the baseline). */
export class ColumnLedger {
  private taken = new Map<string, RemovedColumn>();
  private onTheWay = new Map<number, Map<string, RemovedColumn>>();
  private next = 0;
  private shown: Map<string, RemovedColumn & { updatedAt: string }> | null = null;
  /** After each load. */
  seen(files: readonly FileColumnsView[] | undefined): void {
    const now = new Map<string, RemovedColumn & { updatedAt: string }>();
    for (const f of files ?? []) for (const r of f.columns) now.set(r.id, { role: r.role, normalized: r.normalized, updatedAt: r.updatedAt });
    const before = this.shown;
    this.shown = now;
    if (!before) return;
    for (const [id, r] of now) if (before.get(id)?.updatedAt !== r.updatedAt) this.taken.set(id, { role: r.role, normalized: r.normalized });
    for (const [id, r] of before) if (!now.has(id)) this.taken.set(id, { role: r.role, normalized: r.normalized });
  }
  /** A 409's column rows (ids): changed elsewhere, reported for good (call before settle). */
  changedElsewhere(ids: readonly string[]): void {
    for (const id of ids) {
      let r: RemovedColumn | undefined = this.shown?.get(id);
      for (const rows of this.onTheWay.values()) r = rows.get(id) ?? r;
      if (r) this.taken.set(id, { role: r.role, normalized: r.normalized });
    }
  }
  start(drafts: readonly ColumnDraft[]): number {
    const token = ++this.next;
    this.onTheWay.set(token, new Map(drafts.map((d) => [d.id, { role: d.role, normalized: d.normalized }])));
    return token;
  }
  settle(token: number, outcome: "saved" | "refused" | "unknown"): void {
    const rows = this.onTheWay.get(token);
    if (!rows) return;
    this.onTheWay.delete(token);
    if (outcome !== "refused") for (const [id, r] of rows) this.taken.set(id, r);
  }
  report(): RemovedColumn[] {
    const all = new Map(this.taken);
    for (const rows of this.onTheWay.values()) for (const [id, r] of rows) all.set(id, r);
    return [...all.values()];
  }
}

const normH = (t: string) => t.normalize("NFC").trim().replace(/\s+/g, " ").toUpperCase();

/** Review #7420 W1: everything the Import dialog forgets when Pairings closes, in ONE step (two separate
 *  state updates from the same old `columns` would let the second put back what the first dropped). */
export function forgetAfterPairingsClose<K extends NonNullable<Parameters<typeof forgetChangedPairings>[1]>>(
  s: { codes: Readonly<Record<string, string>>; names: Readonly<Record<string, string>>; columns: Readonly<Record<string, unknown>>; dateCols: Readonly<Record<string, number>> },
  kept: K | null, changed: readonly ChangedPairing[], removed: readonly RemovedColumn[],
) {
  const a = forgetChangedPairings({ codes: s.codes, names: s.names, columns: s.columns }, kept, changed);
  const b = forgetRemovedColumns(a.columns, s.dateCols, removed);
  return { codes: a.codes, names: a.names, kept: a.kept, columns: b.columns, dateCols: b.dateCols };
}

/** Review #7416 W2: the Import dialog's own answers would put a removed answer back on its next Show:
 *  drop its column choice for every removed header, and its date choices when a date answer went. */
export function forgetRemovedColumns<C>(
  columns: Readonly<Record<string, C>>, dateCols: Readonly<Record<string, number>>, removed: readonly RemovedColumn[],
): { columns: Record<string, C>; dateCols: Record<string, number> } {
  const heads = new Set(removed.filter((r) => r.role === "column").map((r) => normH(r.normalized)));
  const date = removed.some((r) => r.role === "date");
  return {
    columns: Object.fromEntries(Object.entries(columns).filter(([h]) => !heads.has(normH(h)))),
    dateCols: date ? {} : { ...dateCols },
  };
}
