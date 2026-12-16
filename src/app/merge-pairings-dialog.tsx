"use client";

/**
 * Card #993 P3c-2: the Pairings list. Every code and name "Merge with a file" remembers (P3b), and every
 * text remembered as Don't import (P3c-1), with who remembered it and when. A change or Remove is one PUT
 * to the one-pairing route, naming the owner this list loaded (`expect`): a list changed meanwhile is
 * refused (409), never overwritten, and reloads. Each request carries a sequence: a reply for a closed
 * list or an older load is dropped. On close it names every text a change may have reached (review
 * #7143 W2): those the server took, and those still on their way (a reply after close is dropped, but
 * the PUT may still commit). Card #1018 L3a: drawn as the approved mockup M1c (template.html .prs/.pr):
 * rows made in the last 10 minutes are green with "just now"; dates are the app's time zone (card #320).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import { MERGE_SKIP } from "@/lib/merge-skip";
import { wallClock } from "@/lib/time-zone";
import { useTimeZone } from "./time-zone-provider";
import { PairSelect } from "./pair-select";
import type { PairingRow } from "@/lib/merge-pairing";
import type { ChangedPairing } from "@/lib/merge-reconcile";
type List = { mayEdit: boolean; codes: PairingRow[]; names: PairingRow[] };
type Kind = "code" | "name";

/** Card #1018 L3a: the mockup's .pr row, and .pr.new for a row made in the last 10 minutes. */
const PR = "flex flex-wrap items-center gap-x-[10px] gap-y-1 border-b border-[#1e293b] text-[13px]";
const PR_OLD = "py-[7px]";
const PR_NEW = "-mx-2 rounded-md bg-[#0f2e1d] px-2 py-[7px]";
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

/** Every text a change may have reached: taken, or still on its way (an unanswered PUT may commit). */
export function changedTexts(taken: ReadonlyMap<string, ChangedPairing>, onTheWay: ReadonlyMap<string, ChangedPairing>): ChangedPairing[] {
  return [...new Map([...taken, ...onTheWay]).values()];
}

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

/** Card #1018 L3a: a row's menu as data for PairSelect: "—" first when the row has no owner (two people),
 *  the choices (pairingOptions), Don't import last. */
export function pairingMenu(to: string | null, choices: readonly { id: string; label: string }[]): { value: string; label: string }[] {
  return [
    ...(to === null ? [{ value: "", label: "—" }] : []),
    ...pairingOptions(to, choices).map((o) => ({ value: o.id, label: o.label })),
    { value: MERGE_SKIP, label: "Don't import" },
  ];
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
  /** Taken once per load, with the list: rows do not change while the dialog is open. */
  const [now, setNow] = useState(() => new Date(0));
  const { zone } = useTimeZone();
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
      setNow(new Date());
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
    <section data-pairings-section={kind}>
      <h3 className="mb-1.5 mt-[14px] text-[12px] font-semibold uppercase tracking-[.04em] text-[#94a3b8]">{kind === "code" ? "Shifts" : "Staff"}</h3>
      {rows.length === 0 ? <p className="text-[12px] text-[#64748b]">None remembered.</p> : rows.map((r) => {
        const k = rowKey(kind, r);
        const editable = !!list?.mayEdit && !r.conflict;
        return (
          <div key={k} data-pairing-row={kind} data-pairing-new={isNewPairing(r.createdAt, now) || undefined} className={`${PR} ${isNewPairing(r.createdAt, now) ? PR_NEW : PR_OLD}`}>
            <span className="w-[110px] shrink-0 truncate font-bold" title={`"${r.text}"`}>&quot;{r.text}&quot;</span>
            <span aria-hidden="true" className="text-[#64748b]">→</span>
            <PairSelect minWidth={120} aria-label={`"${r.text}" is read as`} disabled={!editable || saving !== null} value={r.to ?? ""} none={null} options={pairingMenu(r.to, kind === "code" ? shiftTypes.map((s) => ({ id: s.id, label: s.code })) : staff.map((s) => ({ id: s.id, label: s.initials })))} onChange={(v) => void save(kind, r, v)} />
            <span data-pairing-stamp className="flex-1 text-[12px] text-[#64748b]">{stampText(r, now, zone)}</span>
            {editable ? <button type="button" className="rounded text-[12px] text-[#fca5a5] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-40" disabled={saving !== null} onClick={() => void save(kind, r, null)}>Remove</button> : null}
            {r.conflict ? <span className="basis-full text-[12px] text-[#fbbf24]">{PAIRINGS_CONFLICT}</span> : null}
            {rowNote[k] ? <span data-pairing-note className="basis-full text-[12px] text-[#fbbf24]">{rowNote[k]}</span> : null}
          </div>
        );
      })}
    </section>
  );

  return (
    <div data-print-hide className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50" onClick={close}>
      {/* Card #1018 L3a: the approved mockup M1c, in the M1 box (L1). */}
      <div className="w-[560px] max-w-[95vw] max-h-[85vh] overflow-y-auto rounded-xl border border-[#334155] bg-[#111827] px-[22px] py-5 shadow-[0_20px_50px_rgba(0,0,0,.5)] text-[#e2e8f0]" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Pairings">
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-[18px] font-semibold text-[#e2e8f0]">Pairings</h2>
          <button type="button" className="rounded-md bg-[#334155] px-2.5 py-1 text-[12px] font-medium text-[#cbd5e1] hover:bg-[#475569]" onClick={close}>Done</button>
        </div>
        {error ? <p data-pairings-error className="mt-2 text-[12px] text-[#fbbf24]">{error}</p> : null}
        {!list && !error ? <p className="mt-2 text-[12px] text-[#94a3b8]">Loading…</p> : null}
        {list ? (
          <>
            {!list.mayEdit ? <p data-pairings-read-only className="mt-2 text-[12px] text-[#64748b]">{PAIRINGS_READ_ONLY}</p> : null}
            {section("code", list.codes)}
            {section("name", list.names)}
          </>
        ) : null}
      </div>
    </div>
  );
}
