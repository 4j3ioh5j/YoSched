"use client";

/**
 * Card #993 P3c-2: the Pairings list. Every code and name "Merge with a file" remembers (P3b), and every
 * text remembered as Don't import (P3c-1), with who remembered it and when. A change or Remove is one PUT
 * to the one-pairing route, naming the owner this list loaded (`expect`): a list changed meanwhile is
 * refused (409), never overwritten, and reloads. Each request carries a sequence: a reply for a closed
 * list or an older load is dropped. On close it names every text a change may have reached (review
 * #7143 W2): those the server took, and those still on their way (a reply after close is dropped, but
 * the PUT may still commit).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import { MERGE_SKIP } from "@/lib/merge-skip";
import type { PairingRow } from "@/lib/merge-pairing";
import type { ChangedPairing } from "@/lib/merge-reconcile";
type List = { mayEdit: boolean; codes: PairingRow[]; names: PairingRow[] };
type Kind = "code" | "name";

const INPUT = "bg-slate-800 border border-slate-600 rounded px-2 py-1 text-sm text-slate-100 disabled:opacity-50";
const BTN = "px-3 py-1.5 text-xs rounded disabled:opacity-40";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "<Mon D>", the year too when it is not this year; "just now" under a minute; "—" when not recorded. */
export function whenText(iso: string | null, now = new Date()): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  if (now.getTime() - d.getTime() < 60_000 && now.getTime() >= d.getTime()) return "just now";
  const md = `${MONTHS[d.getMonth()]} ${d.getDate()}`;
  return d.getFullYear() === now.getFullYear() ? md : `${md}, ${d.getFullYear()}`;
}

/** "<who> · <when>" under a row ("—" alone when neither is recorded). */
export function stampText(r: Pick<PairingRow, "createdAt" | "createdBy">, now = new Date()): string {
  if (!r.createdAt && !r.createdBy) return "—";
  return `${r.createdBy ?? "—"} · ${whenText(r.createdAt, now)}`;
}

/** Every text a change may have reached: taken, or still on its way (an unanswered PUT may commit). */
export function changedTexts(taken: ReadonlyMap<string, ChangedPairing>, onTheWay: ReadonlyMap<string, ChangedPairing>): ChangedPairing[] {
  return [...new Map([...taken, ...onTheWay]).values()];
}

export const PAIRINGS_FOOTER = "Changes apply the next time a file is shown on the schedule.";
export const PAIRINGS_READ_ONLY = "Only people who can edit Settings can change pairings.";
export const PAIRINGS_OLD_SERVER = "This YoSched cannot list pairings yet.";
export const PAIRINGS_STALE = "Changed meanwhile: reload the list.";
export const PAIRINGS_CONFLICT = "Remembered for more than one person: fix it in Settings › File merge.";
/** The owner of a row is not among the codes/initials this page has (a select must never show another). */
export const PAIRINGS_NOT_HERE = "(not on this page)";

/** The select's choices for one row: the page's codes or initials, the row's own owner when the page
 *  lacks it (so the select shows what is stored, never the first choice), and Don't import. */
export function pairingOptions(to: string | null, choices: readonly { id: string; label: string }[]): { id: string; label: string }[] {
  const out = [...choices];
  if (to !== null && to !== MERGE_SKIP && !choices.some((c) => c.id === to)) out.unshift({ id: to, label: PAIRINGS_NOT_HERE });
  return out;
}

export default function MergePairingsDialog({ staff, shiftTypes, onClose, onLoaded }: {
  staff: readonly { id: string; initials: string }[];
  shiftTypes: readonly { id: string; code: string }[];
  /** The texts whose pairing may have changed here (empty: none): the merge dialog forgets its own
   *  choices for them and its review is stale. */
  onClose: (changed: ChangedPairing[]) => void;
  /** How many texts the list holds, after each load. */
  onLoaded?: (count: number) => void;
}) {
  const [list, setList] = useState<List | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rowNote, setRowNote] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const seq = useRef(0);
  const mounted = useRef(true);
  /** Texts the server took (or may have taken) a change for, and texts whose PUT is still on its way (keyed kind|normalized). */
  const changed = useRef(new Map<string, ChangedPairing>());
  const pending = useRef(new Map<string, ChangedPairing>());
  const onLoadedRef = useRef(onLoaded);
  useEffect(() => { onLoadedRef.current = onLoaded; });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; seq.current++; }; }, []);

  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const r = await fetch("/api/settings/file-merge/pairing");
      const b = await r.json().catch(() => null);
      if (my !== seq.current || !mounted.current) return;
      if (r.status === 405) { setError(PAIRINGS_OLD_SERVER); return; }
      if (!r.ok) { setError(b?.error ?? `The server answered ${r.status}.`); return; }
      setError(null);
      setList(b as List);
      onLoadedRef.current?.((b as List).codes.length + (b as List).names.length);
    } catch (e) {
      if (my === seq.current && mounted.current) setError(e instanceof Error ? e.message : "Could not load the pairings.");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const close = () => { seq.current++; onClose(changedTexts(changed.current, pending.current)); };
  useEscape(close);

  const rowKey = (kind: Kind, r: PairingRow) => `${kind}|${r.normalized}`;
  async function save(kind: Kind, r: PairingRow, to: string | null) {
    if (!list?.mayEdit || saving || r.conflict) return;
    const k = rowKey(kind, r);
    const my = ++seq.current;
    setSaving(k);
    setRowNote((n) => { const c = { ...n }; delete c[k]; return c; });
    const text: ChangedPairing = { kind, normalized: r.normalized };
    pending.current.set(k, text);
    try {
      const res = await fetch("/api/settings/file-merge/pairing", {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ kind, text: r.text, to, expect: r.to }),
      });
      // Settled whatever the list shows now: the server took it, or refused it (nothing changed).
      pending.current.delete(k);
      if (res.ok) changed.current.set(k, text);
      const b = await res.json().catch(() => null);
      if (my !== seq.current || !mounted.current) return;
      if (!res.ok) setRowNote((n) => ({ ...n, [k]: res.status === 409 ? PAIRINGS_STALE : (b?.error ?? `The server answered ${res.status}.`) }));
      setSaving(null);
      await load(); // a 409 reloads too: the row then shows what it is now
    } catch (e) {
      // No answer: the change may have reached the server. It counts as changed for good (a later
      // refused retry of the same row must not clear it).
      pending.current.delete(k);
      changed.current.set(k, text);
      if (my === seq.current && mounted.current) {
        setSaving(null);
        setRowNote((n) => ({ ...n, [k]: e instanceof Error ? e.message : "The change failed." }));
      }
    }
  }

  const section = (kind: Kind, rows: PairingRow[]) => (
    <section data-pairings-section={kind} className="space-y-1">
      <h3 className="text-sm font-semibold text-slate-200">{kind === "code" ? "Shifts" : "Staff"}</h3>
      {rows.length === 0 ? <p className="text-xs text-slate-500">None remembered.</p> : rows.map((r) => {
        const k = rowKey(kind, r);
        const opts = pairingOptions(r.to, kind === "code" ? shiftTypes.map((s) => ({ id: s.id, label: s.code })) : staff.map((s) => ({ id: s.id, label: s.initials })));
        const editable = !!list?.mayEdit && !r.conflict;
        return (
          <div key={k} data-pairing-row={kind} className="flex flex-wrap items-center gap-2 text-sm">
            <span className="text-slate-100">&quot;{r.text}&quot; →</span>
            <select className={INPUT} aria-label={`"${r.text}" is read as`} disabled={!editable || saving !== null} value={r.to ?? ""} onChange={(e) => void save(kind, r, e.target.value)}>
              {r.to === null ? <option value="">—</option> : null}
              {opts.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
              <option value={MERGE_SKIP}>Don&apos;t import</option>
            </select>
            <span data-pairing-stamp className="text-xs text-slate-500">{stampText(r)}</span>
            {editable ? <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} disabled={saving !== null} onClick={() => void save(kind, r, null)}>Remove</button> : null}
            {r.conflict ? <span className="text-xs text-amber-300">{PAIRINGS_CONFLICT}</span> : null}
            {rowNote[k] ? <span data-pairing-note className="text-xs text-amber-300">{rowNote[k]}</span> : null}
          </div>
        );
      })}
    </section>
  );

  return (
    <div data-print-hide className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50" onClick={close}>
      <div className="bg-slate-900 border border-slate-700 rounded-lg w-[min(48rem,95vw)] max-h-[85vh] overflow-y-auto p-5 space-y-4" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Pairings">
        <div className="flex items-center justify-between">
          <h2 className="text-lg font-semibold text-slate-100">Pairings</h2>
          <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={close}>Close</button>
        </div>
        <p className="text-xs text-slate-400">What &quot;Merge with a file&quot; reads each remembered code and name as, newest first.</p>
        {error ? <p data-pairings-error className="text-sm text-amber-300">{error}</p> : null}
        {!list && !error ? <p className="text-sm text-slate-400">Loading…</p> : null}
        {list ? (
          <>
            {!list.mayEdit ? <p data-pairings-read-only className="text-xs text-slate-500">{PAIRINGS_READ_ONLY}</p> : null}
            {section("code", list.codes)}
            {section("name", list.names)}
          </>
        ) : null}
        <p className="text-xs text-slate-500 border-t border-slate-700 pt-3">{PAIRINGS_FOOTER}</p>
      </div>
    </div>
  );
}
