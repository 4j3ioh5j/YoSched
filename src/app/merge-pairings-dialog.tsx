"use client";

/**
 * Card #993 P3c-2: the Pairings list. Every code and name "Merge with a file" remembers (P3b), and every
 * text remembered as Don't import (P3c-1), with who remembered it and when. Card #1018 L3a: drawn as the
 * approved mockup M1c (template.html .prs/.pr): rows made in the last 10 minutes are green with "just
 * now"; dates are the app's time zone (card #320).
 *
 * Card #1020 (mockup M1c rev 2): a pick or Remove waits on screen (blue edge "· changed", or struck
 * through with Undo) until Save, which sends every change at once to POST /pairings; the server takes
 * all or none. A row changed meanwhile (409) reloads the list, marks it and drops only its change; a
 * refused row (400) is marked and every change stays. Each draft keeps the owner its row showed when it
 * was made (src/lib/merge-pairings-drafts.ts), checked again after every reload. Cancel and Escape drop
 * the changes; the dim area does nothing while one can be made. Every close names every text a Save
 * took or may have taken (SaveLedger, review #7304), so the Merge dialog forgets its own choice for each.
 * People who can't edit Settings see the list only, with Done.
 *
 * Card #1018 L3b: a third section, Columns: each file's remembered column and date answers (card #1021),
 * one sub-heading per file, rows `"HEADER" → what it is read as`. Only Remove is offered (struck through
 * with Undo until Save). A Save with any Remove goes to POST /pairings-columns with the Shifts and Staff
 * changes (all or none; an older server answers 404 and saves nothing); one without keeps POST /pairings.
 * Each Remove keeps the updatedAt its row showed (a Show that changed the row after → 409, marked). Every
 * close also names every column a Save removed or may have removed (ColumnLedger), so the Import dialog
 * forgets its own answer for each (review #7416 W2).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import { MERGE_SKIP } from "@/lib/merge-skip";
import { wallClock } from "@/lib/time-zone";
import { useTimeZone } from "./time-zone-provider";
import { PairSelect } from "./pair-select";
import type { PairingRow } from "@/lib/merge-pairing";
import type { ChangedPairing } from "@/lib/merge-reconcile";
import {
  ColumnLedger, SaveLedger, batchOf, columnBatchOf, columnDraftAfter, draftAfterPick, draftKey, footText, reconcileColumnDrafts, reconcileDrafts,
  replyOutcome, saveRouteOf, settleReply, type ColumnDraft, type Draft, type RemovedColumn,
} from "@/lib/merge-pairings-drafts";
import type { FileColumns, FileColumnRow } from "@/lib/merge-file-columns-list";
/** `files`: card #1018 L3b; an older server sends none. */
type List = { mayEdit: boolean; codes: PairingRow[]; names: PairingRow[]; files?: FileColumns[] };
type Kind = "code" | "name";

/** Card #1018 L3a: the mockup's .pr row, and .pr.new for a row made in the last 10 minutes. */
const PR = "flex flex-wrap items-center gap-x-[10px] gap-y-1 border-b border-[#1e293b] text-[13px]";
const PR_OLD = "py-[7px]";
const PR_NEW = "-mx-2 rounded-md bg-[#0f2e1d] px-2 py-[7px]";
/** Card #1020: mockup rev 2 .pr.chg (a pick not saved yet) and .pr.gone (a Remove not saved yet). */
const PR_CHG = "-mx-2 rounded-md bg-[#0f1d36] px-2 py-[7px] shadow-[inset_3px_0_0_#3b82f6]";
const GONE = "opacity-45 line-through";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const NEW_MS = 10 * 60_000;

/** Made in the last 10 minutes (recorded, a date, and not ahead of `now`): drawn green (mockup .pr.new). */
export function isNewPairing(createdAt: string | null, now: Date): boolean {
  if (!createdAt) return false;
  const t = new Date(createdAt).getTime();
  if (Number.isNaN(t)) return false;
  const age = now.getTime() - t;
  return age >= 0 && age < NEW_MS;
}

/** "<Mon D>" in `zone`, the year too when it is not `now`'s year there; "—" when not recorded. */
export function whenText(iso: string | null, now: Date, zone: string): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const w = wallClock(d, zone);
  const md = `${MONTHS[w.month - 1]} ${w.day}`;
  return w.year === wallClock(now, zone).year ? md : `${md}, ${w.year}`;
}

/** Under a row: a new row only how long ago ("just now", "N min ago", as the mockup); an older one
 *  "<who> · <when>" ("—" alone when neither is recorded). */
export function stampText(r: Pick<PairingRow, "createdAt" | "createdBy">, now: Date, zone: string): string {
  if (isNewPairing(r.createdAt, now)) {
    const min = Math.floor((now.getTime() - new Date(r.createdAt!).getTime()) / 60_000);
    return min < 1 ? "just now" : `${min} min ago`;
  }
  if (!r.createdAt && !r.createdBy) return "—";
  return `${r.createdBy ?? "—"} · ${whenText(r.createdAt, now, zone)}`;
}

export const PAIRINGS_READ_ONLY = "Only people who can edit Settings can change pairings.";
export const PAIRINGS_OLD_SERVER = "This YoSched cannot list pairings yet.";
export const PAIRINGS_STALE = "Someone else changed this meanwhile: your change here was dropped.";
/** Card #1020: the server has no batch route (older than this page): nothing was saved. */
export const PAIRINGS_OLD_SERVER_SAVE = "This YoSched cannot save pairings together yet. Reload the page.";
/** Card #1020: no answer to a Save: it may have been saved; the list reloads to show what was. */
export const PAIRINGS_SAVE_UNKNOWN = "No answer from the server. The list was reloaded to show what was saved.";
/** Statuses after which nothing was saved; any other failure may have been (SaveLedger "unknown"). */
export const PAIRINGS_REFUSED_STATUSES: readonly number[] = [400, 403, 404, 405, 409];
/** Card #1018 L3b: the server lists no remembered columns (older than this page). */
export const PAIRINGS_COLUMNS_OLD_SERVER = "This YoSched cannot list remembered columns yet.";
/** Card #1018 L3b: a column row's note key (its row id; never a pairing key, which has "code|"/"name|"). */
export const columnNoteKey = (id: string) => `column|${id}`;
/** Card #1018 L3b: the column's stamp: when it was last answered (who is not stored). */
export function columnStampText(r: Pick<FileColumnRow, "updatedAt">, now: Date, zone: string): string {
  return isNewPairing(r.updatedAt, now) ? stampText({ createdAt: r.updatedAt, createdBy: null }, now, zone) : whenText(r.updatedAt, now, zone);
}
export const PAIRINGS_CONFLICT = "Remembered for more than one person: fix it in Settings › File import.";
/** The owner of a row is not among the codes/initials this page has (a select must never show another). */
export const PAIRINGS_NOT_HERE = "(not on this page)";

/** The select's choices for one row: the page's codes or initials, the row's own owner when the page
 *  lacks it (so the select shows what is stored, never the first choice), and Don't import. */
export function pairingOptions(to: string | null, choices: readonly { id: string; label: string }[]): { id: string; label: string }[] {
  const out = [...choices];
  if (to !== null && to !== MERGE_SKIP && !choices.some((c) => c.id === to)) out.unshift({ id: to, label: PAIRINGS_NOT_HERE });
  return out;
}

/** Card #1018 L3a: a row's menu as data for PairSelect: "—" first when the row has no owner (two people),
 *  the choices (pairingOptions), Don't import last. */
export function pairingMenu(to: string | null, choices: readonly { id: string; label: string }[]): { value: string; label: string }[] {
  return [
    ...(to === null ? [{ value: "", label: "—" }] : []),
    ...pairingOptions(to, choices).map((o) => ({ value: o.id, label: o.label })),
    { value: MERGE_SKIP, label: "Don't import" },
  ];
}

/** Card #1018 L3b: the Columns section: each file's remembered columns, one sub-heading per file. Only
 *  Remove (with Undo) is offered: a column is answered in Import, not here. `removed`: the Removes not
 *  saved yet (row ids); `notes`: by columnNoteKey. Read-only (editor false): no buttons. */
export function PairingsColumns({ files, removed, editor, saving, now, zone, notes, onRemove }: {
  files: readonly FileColumns[] | undefined;
  removed: ReadonlyMap<string, unknown>;
  editor: boolean; saving: boolean; now: Date; zone: string;
  notes: Readonly<Record<string, string>>;
  onRemove: (fileId: string, r: FileColumnRow, on: boolean) => void;
}) {
  return (
    <section data-pairings-section="column">
      <h3 className="mb-1.5 mt-[14px] text-[12px] font-semibold uppercase tracking-[.04em] text-[#94a3b8]">Columns</h3>
      {files === undefined ? <p data-pairings-columns-old className="text-[12px] text-[#64748b]">{PAIRINGS_COLUMNS_OLD_SERVER}</p>
        : files.length === 0 ? <p className="text-[12px] text-[#64748b]">None remembered.</p>
        : files.map((f) => (
          <div key={f.id} data-pairings-file={f.id}>
            <h4 className="mb-0.5 mt-2 truncate text-[12px] font-semibold text-[#cbd5e1]" title={f.name}>{f.name}</h4>
            {f.columns.map((r) => {
              const k = columnNoteKey(r.id);
              const gone = removed.has(r.id);
              const fresh = isNewPairing(r.updatedAt, now);
              return (
                <div key={r.id} data-pairing-row="column" data-pairing-new={fresh || undefined} data-pairing-draft={gone ? "removed" : undefined} className={`${PR} ${!gone && fresh ? PR_NEW : PR_OLD}`}>
                  <span className={`w-[110px] shrink-0 truncate font-bold ${gone ? GONE : ""}`} title={`"${r.header}"`}>&quot;{r.header}&quot;</span>
                  <span aria-hidden="true" className="text-[#64748b]">→</span>
                  <span data-pairing-answer className={`${gone ? GONE : ""} ${r.gone ? "italic text-[#94a3b8]" : ""}`}>{r.answer}</span>
                  <span data-pairing-stamp className="flex-1 text-[12px] text-[#64748b]"><span className={gone ? GONE : undefined}>{columnStampText(r, now, zone)}</span></span>
                  {editor && gone ? <button type="button" data-pairing-col-undo className="rounded text-[12px] text-[#93c5fd] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40" disabled={saving} onClick={() => onRemove(f.id, r, false)}>Undo</button> : null}
                  {editor && !gone ? <button type="button" data-pairing-col-remove className="rounded text-[12px] text-[#fca5a5] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40" disabled={saving} onClick={() => onRemove(f.id, r, true)}>Remove</button> : null}
                  {notes[k] ? <span data-pairing-note className="basis-full text-[12px] text-[#fbbf24]">{notes[k]}</span> : null}
                </div>
              );
            })}
          </div>
        ))}
    </section>
  );
}

export default function MergePairingsDialog({ staff, shiftTypes, onClose, onLoaded }: {
  staff: readonly { id: string; initials: string }[];
  shiftTypes: readonly { id: string; code: string }[];
  /** Every text a Save here took or may have taken (empty: none): the merge dialog forgets its own
   *  choices for them and its review is stale. */
  onClose: (changed: ChangedPairing[], removedColumns: RemovedColumn[]) => void;
  /** How many texts the list holds, after each load. */
  onLoaded?: (count: number) => void;
}) {
  const [list, setList] = useState<List | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rowNote, setRowNote] = useState<Record<string, string>>({});
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  /** The changes not saved yet (card #1020), mirrored in a ref so a reply reconciles the latest. */
  const [drafts, setDraftsState] = useState<ReadonlyMap<string, Draft>>(() => new Map());
  const draftsRef = useRef<ReadonlyMap<string, Draft>>(drafts);
  const setDrafts = (d: ReadonlyMap<string, Draft>) => { draftsRef.current = d; setDraftsState(d); };
  /** Card #1018 L3b: the column Removes not saved yet, keyed by row id (mirrored in a ref, as drafts). */
  const [colDrafts, setColDraftsState] = useState<ReadonlyMap<string, ColumnDraft>>(() => new Map());
  const colDraftsRef = useRef<ReadonlyMap<string, ColumnDraft>>(colDrafts);
  const setColDrafts = (d: ReadonlyMap<string, ColumnDraft>) => { colDraftsRef.current = d; setColDraftsState(d); };
  /** Taken once per load, with the list: rows do not change while the dialog is open. */
  const [now, setNow] = useState(() => new Date(0));
  const { zone } = useTimeZone();
  const seq = useRef(0);
  const mounted = useRef(true);
  const ledger = useRef(new SaveLedger());
  const colLedger = useRef(new ColumnLedger());
  const onLoadedRef = useRef(onLoaded);
  useEffect(() => { onLoadedRef.current = onLoaded; });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; seq.current++; }; }, []);

  /** Load the list; then every draft is checked against it, and `stale` rows (a 409's) lose theirs
   *  (`staleColumns`: column row ids). */
  const load = useCallback(async (stale: readonly string[] = [], staleColumns: readonly string[] = []) => {
    const my = ++seq.current;
    try {
      const r = await fetch("/api/settings/file-merge/pairing");
      const b = await r.json().catch(() => null);
      if (my !== seq.current || !mounted.current) return;
      if (r.status === 405) { setError(PAIRINGS_OLD_SERVER); return; }
      if (!r.ok) { setError(b?.error ?? `The server answered ${r.status}.`); return; }
      setError(null);
      setNow(new Date());
      setList(b as List);
      ledger.current.seen(b as List); // review #7307: rows changed elsewhere are reported on close
      colLedger.current.seen((b as List).files); // review #7420 W2: and columns
      const kept = new Map(draftsRef.current);
      for (const k of stale) kept.delete(k);
      const fixed = reconcileDrafts(kept, b as List);
      setDrafts(fixed.drafts);
      const keptCols = new Map(colDraftsRef.current);
      for (const id of staleColumns) keptCols.delete(id);
      const fixedCols = reconcileColumnDrafts(keptCols, (b as List).files);
      setColDrafts(fixedCols.drafts);
      const marked = [...new Set([...stale, ...fixed.stale, ...[...staleColumns, ...fixedCols.stale].map(columnNoteKey)])];
      if (marked.length) setRowNote((n) => ({ ...n, ...Object.fromEntries(marked.map((k) => [k, PAIRINGS_STALE])) }));
      onLoadedRef.current?.((b as List).codes.length + (b as List).names.length);
    } catch (e) {
      if (my === seq.current && mounted.current) setError(e instanceof Error ? e.message : "Could not load the pairings.");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  /** Once only (review #7306 note): a Save's close and an Escape in the same moment report once. No
   *  report on unmount: the only unmount without a close is the parent going away with its choices,
   *  and a report from an effect cleanup would close the dialog when React replays effects. */
  const closed = useRef(false);
  const close = () => { if (closed.current) return; closed.current = true; seq.current++; onClose(ledger.current.report(), colLedger.current.report()); };
  useEscape(close);

  const rowKey = (kind: Kind, r: PairingRow) => draftKey(kind, r.normalized);
  function pick(kind: Kind, r: PairingRow, to: string | null) {
    if (!list?.mayEdit || saving || r.conflict) return;
    setDrafts(draftAfterPick(draftsRef.current, kind, r, to));
    const k = rowKey(kind, r);
    setRowNote((n) => { const c = { ...n }; delete c[k]; return c; });
    setSaveError(null);
  }

  /** Card #1018 L3b: Remove (on) or Undo (off) for one remembered column. */
  function removeColumn(fileId: string, r: FileColumnRow, on: boolean) {
    if (!list?.mayEdit || saving) return;
    setColDrafts(columnDraftAfter(colDraftsRef.current, fileId, r, on));
    const k = columnNoteKey(r.id);
    setRowNote((n) => { const c = { ...n }; delete c[k]; return c; });
    setSaveError(null);
  }

  async function save() {
    if (!list?.mayEdit || saving || draftsRef.current.size + colDraftsRef.current.size === 0) return;
    const changes = batchOf(draftsRef.current);
    const cols = [...colDraftsRef.current.values()];
    const token = ledger.current.start([...draftsRef.current.values()].map((d) => ({ kind: d.kind, normalized: d.normalized })));
    const colToken = colLedger.current.start(cols);
    const my = ++seq.current;
    setSaving(true);
    setRowNote({});
    setSaveError(null);
    let res: Response;
    try {
      // Card #1018 L3b: with no column Remove, the same request as before; with one, the new route
      // (never /pairings: an older server would ignore the columns there and answer OK).
      res = await fetch(saveRouteOf(cols.length), {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify(cols.length ? { changes, columns: columnBatchOf(colDraftsRef.current) } : { changes }),
      });
    } catch {
      // No answer: it may have been saved. Its texts count as changed for good (review #7304).
      ledger.current.settle(token, "unknown");
      colLedger.current.settle(colToken, "unknown");
      if (my !== seq.current || !mounted.current) return;
      setSaving(false);
      setSaveError(PAIRINGS_SAVE_UNKNOWN);
      await load();
      return;
    }
    // Settled whatever the dialog shows now (even after Cancel): taken, refused, or maybe taken. The
    // body is read before the batch settles (card #1023), and a 409's rows count as changed elsewhere
    // (review #7307): the Merge dialog's own choices for them are stale too.
    const { body: b, stale } = await settleReply(ledger.current, token, res, PAIRINGS_REFUSED_STATUSES);
    const staleCols = res.status === 409 && b && Array.isArray(b.stale)
      ? (b.stale as unknown[]).flatMap((x) => { const r = x as { kind?: unknown; id?: unknown } | null; return r?.kind === "column" && typeof r.id === "string" ? [r.id] : []; })
      : [];
    // Review #7420 W2: a 409's columns were changed elsewhere: reported on close even though this Save is refused.
    colLedger.current.changedElsewhere(staleCols);
    colLedger.current.settle(colToken, replyOutcome(res, b, PAIRINGS_REFUSED_STATUSES));
    if (my !== seq.current || !mounted.current) return;
    setSaving(false);
    if (res.ok) { close(); return; }
    if (res.status === 409) {
      setSaveError(b?.error ?? PAIRINGS_STALE);
      await load(stale.map((x) => draftKey(x.kind, x.normalized)), staleCols);
      return;
    }
    if (res.status === 400 && b?.refused) { setRowNote({ [draftKey(b.refused.kind, b.refused.normalized)]: b.error ?? `The server answered ${res.status}.` }); return; }
    if (res.status === 404 || res.status === 405) { setSaveError(PAIRINGS_OLD_SERVER_SAVE); return; }
    setSaveError(b?.error ?? `The server answered ${res.status}.`);
    if (!PAIRINGS_REFUSED_STATUSES.includes(res.status)) await load();
  }

  const editor = !!list?.mayEdit;
  const section = (kind: Kind, rows: PairingRow[]) => (
    <section data-pairings-section={kind}>
      <h3 className="mb-1.5 mt-[14px] text-[12px] font-semibold uppercase tracking-[.04em] text-[#94a3b8]">{kind === "code" ? "Shifts" : "Staff"}</h3>
      {rows.length === 0 ? <p className="text-[12px] text-[#64748b]">None remembered.</p> : rows.map((r) => {
        const k = rowKey(kind, r);
        const editable = !!list?.mayEdit && !r.conflict;
        const d = drafts.get(k);
        const gone = !!d && d.to === null;
        const moved = !!d && d.to !== null;
        const look = moved ? PR_CHG : gone ? PR_OLD : isNewPairing(r.createdAt, now) ? PR_NEW : PR_OLD; // rev 2: .pr.gone is a plain row, struck through
        return (
          <div key={k} data-pairing-row={kind} data-pairing-new={isNewPairing(r.createdAt, now) || undefined} data-pairing-draft={moved ? "changed" : gone ? "removed" : undefined} className={`${PR} ${look}`}>
            <span className={`w-[110px] shrink-0 truncate font-bold ${gone ? GONE : ""}`} title={`"${r.text}"`}>&quot;{r.text}&quot;</span>
            <span aria-hidden="true" className="text-[#64748b]">→</span>
            <span className={gone ? GONE : undefined}>
              <PairSelect minWidth={120} aria-label={`"${r.text}" is read as`} disabled={!editable || saving || gone} value={moved ? d.to ?? "" : r.to ?? ""} none={null} options={pairingMenu(r.to, kind === "code" ? shiftTypes.map((s) => ({ id: s.id, label: s.code })) : staff.map((s) => ({ id: s.id, label: s.initials })))} onChange={(v) => pick(kind, r, v)} />
            </span>
            <span data-pairing-stamp className="flex-1 text-[12px] text-[#64748b]"><span className={gone ? GONE : undefined}>{stampText(r, now, zone)}</span>{moved ? <span className="text-[11px] text-[#93c5fd]"> · changed</span> : null}</span>
            {editable && gone ? <button type="button" data-pairing-undo className="rounded text-[12px] text-[#93c5fd] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40" disabled={saving} onClick={() => pick(kind, r, r.to)}>Undo</button> : null}
            {editable && !gone ? <button type="button" className="rounded text-[12px] text-[#fca5a5] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40" disabled={saving} onClick={() => pick(kind, r, null)}>Remove</button> : null}
            {r.conflict ? <span className="basis-full text-[12px] text-[#fbbf24]">{PAIRINGS_CONFLICT}</span> : null}
            {rowNote[k] ? <span data-pairing-note className="basis-full text-[12px] text-[#fbbf24]">{rowNote[k]}</span> : null}
          </div>
        );
      })}
    </section>
  );

  const pending = drafts.size + colDrafts.size;

  return (
    <div data-print-hide className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50" onClick={editor ? undefined : close}>
      {/* Card #1018 L3a: the approved mockup M1c, in the M1 box (L1); card #1020: rev 2's Save and Cancel. */}
      <div className="flex w-[560px] max-w-[95vw] max-h-[85vh] flex-col rounded-xl border border-[#334155] bg-[#111827] px-[22px] py-5 shadow-[0_20px_50px_rgba(0,0,0,.5)] text-[#e2e8f0]" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Pairings">
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-[18px] font-semibold text-[#e2e8f0]">Pairings</h2>
          {editor ? null : <button type="button" className="rounded-md bg-[#334155] px-2.5 py-1 text-[12px] font-medium text-[#cbd5e1] hover:bg-[#475569]" onClick={close}>Done</button>}
        </div>
        <div className="-mx-[22px] min-h-0 flex-1 overflow-y-auto px-[22px]">
          {error ? <p data-pairings-error className="mt-2 text-[12px] text-[#fbbf24]">{error}</p> : null}
          {!list && !error ? <p className="mt-2 text-[12px] text-[#94a3b8]">Loading…</p> : null}
          {list ? (
            <>
              {!list.mayEdit ? <p data-pairings-read-only className="mt-2 text-[12px] text-[#64748b]">{PAIRINGS_READ_ONLY}</p> : null}
              {section("code", list.codes)}
              {section("name", list.names)}
              <PairingsColumns files={list.files} removed={colDrafts} editor={editor} saving={saving} now={now} zone={zone} notes={rowNote} onRemove={removeColumn} />
            </>
          ) : null}
        </div>
        {editor ? (
          <>
            {saveError ? <p data-pairings-save-error className="mt-3 text-[12px] text-[#fbbf24]">{saveError}</p> : null}
            <div className="mt-4 flex items-center gap-[10px] border-t border-[#1e293b] pt-[14px]">
              <button data-pairings-save type="button" disabled={saving || pending === 0} onClick={() => void save()}
                className="rounded-lg bg-[#2563eb] px-4 py-[9px] text-[14px] font-semibold text-white hover:bg-[#1d4ed8] disabled:opacity-45 disabled:hover:bg-[#2563eb]">Save</button>
              <button data-pairings-cancel type="button" onClick={close}
                className="rounded-lg bg-[#334155] px-4 py-[9px] text-[14px] font-medium text-[#e2e8f0] hover:bg-[#475569]">Cancel</button>
              <span data-pairings-left className="ml-auto text-[12px] text-[#64748b]">{saving ? "Saving…" : footText(pending)}</span>
            </div>
          </>
        ) : null}
      </div>
    </div>
  );
}
