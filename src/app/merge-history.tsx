"use client";

/**
 * Card #993 P5-2: the merge history and its Undo, one list shared by the Merge with a file dialog
 * and the orange FM bar's More ▾ menu (both open MergeHistoryDialog since P5-3). Moved from
 * the dialog unchanged in what it sends and says. The list loads itself (again when `refresh`
 * changes); a reply for an older load, or for a closed list, is dropped. An Undo changes the
 * schedule: the host says what then happens (`onUndone`: the page reloads).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";

export type RunCounts = { placed?: number; removed?: number; rejected?: number; agreed?: number; skipped?: number };
export type HistoryRun = { id: string; fileLabel: string; userName: string; fileName: string; rangeStart: string; rangeEnd: string; counts: RunCounts; undoState: string; createdAt: string };

const BTN = "px-3 py-1.5 text-xs rounded disabled:opacity-40";

/** Card #1017: a history row's counts. Changed cells (placed + removed) first, then the cells the run
 *  only recorded as agreed (a Show where the file already agrees, a Mark as saved), skipped (a Mark as
 *  saved's cells changed since) and rejected. A run with none of them says "0 cells". A count that is
 *  not a whole non-negative number (an old or odd row) counts as 0. */
export function runCountsText(counts: RunCounts | null | undefined): string {
  const n = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0);
  const c = counts ?? {};
  const changed = n(c.placed) + n(c.removed);
  const parts: string[] = [];
  if (changed) parts.push(`${changed} cell${changed === 1 ? "" : "s"}`);
  if (n(c.agreed)) parts.push(`${n(c.agreed)} agreed`);
  if (n(c.skipped)) parts.push(`${n(c.skipped)} skipped`);
  if (n(c.rejected)) parts.push(`${n(c.rejected)} rejected`);
  return parts.length ? parts.join(", ") : "0 cells";
}

/** What the page says after an Undo, from the server's answer; null when there is nothing to say. */
export function undoNotes(b: { leftAlone?: unknown[]; agreedLeftAlone?: number; warnings?: string[] } | null): string | null {
  const notes: string[] = [];
  const left = b?.leftAlone?.length ?? 0;
  if (left) notes.push(`${left} cell${left === 1 ? " was" : "s were"} changed after the import (or the person or shift was deleted) and left as they are.`);
  if (b?.agreedLeftAlone) notes.push(`${b.agreedLeftAlone} agreed value${b.agreedLeftAlone === 1 ? " was" : "s were"} left as they are (agreed again since, or the file was forgotten).`);
  if (b?.warnings?.length) notes.push(`The schedule now breaks these rules:\n${b.warnings.join("\n")}`);
  return notes.length ? notes.join("\n\n") : null;
}

/** What an Undo needs from its host. `alive` is the list itself; the host's callbacks run even after
 *  the list is gone (collapsed or closed mid-Undo): the write happened, so the host must stop being
 *  busy and reload the schedule (review #7179). */
export type UndoDeps = {
  post: (runId: string) => Promise<{ ok: boolean; status: number; body: unknown }>;
  alive: () => boolean;
  alert: (text: string) => void;
  onBusy?: (busy: boolean) => void;
  onUndone: () => void;
  /** The Undo failed or its answer was lost: shown only while the list is there. */
  fail: (message: string) => void;
};

export async function runUndo(runId: string, d: UndoDeps): Promise<void> {
  d.onBusy?.(true);
  try {
    const r = await d.post(runId);
    const b = r.body as { error?: string } | null;
    if (!r.ok) { if (d.alive()) d.fail(b?.error ?? `The server answered ${r.status}.`); return; }
    const notes = undoNotes(r.body as Parameters<typeof undoNotes>[0]);
    if (notes) d.alert(notes);
    d.onUndone();
  } catch (e) {
    if (d.alive()) d.fail(e instanceof Error ? e.message : "Undo failed.");
  } finally {
    d.onBusy?.(false);
  }
}

/** What the page does once an Undo is done. It reads Live when the Undo FINISHES, not when it was sent:
 *  the list may have closed and the page entered Live meanwhile, and a reload would drop the Live
 *  sandbox (review #7182). */
export function undoneOnPage(isLive: () => boolean, d: { alert: (t: string) => void; reload: () => void } = {
  alert: (t) => window.alert(t), reload: () => window.location.reload(),
}): void {
  if (isLive()) { d.alert("The import was undone. Leave Live mode and reload the page to see it."); return; }
  d.reload();
}

export function MergeHistoryList({ disabled, refresh = 0, onBeforeUndo, onBusy, onUndone }: {
  /** The host is busy (an Apply on its way): Undo waits. */
  disabled?: boolean;
  /** Load again when this changes (the host recorded something the history shows). */
  refresh?: number;
  /** Called once the Undo is confirmed, before it is sent (the dialog drops its file preview). */
  onBeforeUndo?: () => void;
  onBusy?: (busy: boolean) => void;
  /** The Undo was done: the schedule changed. */
  onUndone: () => void;
}) {
  const [runs, setRuns] = useState<HistoryRun[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [undoing, setUndoing] = useState(false);
  const mounted = useRef(true);
  const seq = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; seq.current++; }; }, []);

  const load = useCallback(async () => {
    const my = ++seq.current;
    try {
      const r = await fetch("/api/schedule/merge/runs");
      const b = await r.json().catch(() => null);
      if (!mounted.current || my !== seq.current) return;
      if (r.ok && Array.isArray(b?.runs)) { setRuns(b.runs as HistoryRun[]); setError(null); } else setError(b?.error ?? `The server answered ${r.status}.`);
    } catch (e) {
      if (mounted.current && my === seq.current) setError(e instanceof Error ? e.message : "Could not load the history.");
    }
  }, []);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { void load(); }, [load, refresh]);

  async function undo(run: HistoryRun) {
    if (undoing || disabled) return;
    if (!window.confirm(`Undo the import of ${run.fileLabel} (${run.rangeStart} to ${run.rangeEnd})? Cells changed since the import are left as they are.`)) return;
    onBeforeUndo?.(); // the schedule it was read from changes (review #5771)
    setUndoing(true);
    setError(null);
    await runUndo(run.id, {
      post: async (id) => {
        const r = await fetch(`/api/schedule/merge/runs/${encodeURIComponent(id)}/undo`, { method: "POST" });
        return { ok: r.ok, status: r.status, body: await r.json().catch(() => null) };
      },
      alive: () => mounted.current,
      alert: (t) => window.alert(t),
      onBusy,
      onUndone,
      fail: (m) => { setError(m); void load(); },
    });
    if (mounted.current) setUndoing(false);
  }

  return (
    <div data-merge-history>
      {error && <p className="text-xs text-red-400 mt-1">{error}</p>}
      {runs === null ? (!error && <p className="text-xs text-slate-500 mt-1">Loading…</p>) : runs.length === 0 ? <p className="text-xs text-slate-500 mt-1">No imports yet.</p> : (
        <table className="w-full text-xs mt-1">
          <tbody>
            {runs.map((h) => (
              <tr key={h.id} className="border-t border-slate-800">
                <td className="p-1">{new Date(h.createdAt).toLocaleString(undefined, { hour12: false })}</td>
                <td className="p-1">{h.fileLabel}</td>
                <td className="p-1">{h.rangeStart} to {h.rangeEnd}</td>
                <td className="p-1">{h.userName}</td>
                <td className="p-1">{runCountsText(h.counts)}</td>
                <td className="p-1">{h.undoState === "none"
                  ? <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} disabled={disabled || undoing} onClick={() => void undo(h)}>Undo</button>
                  : h.undoState === "full" ? "Undone" : "Partly undone"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}

/** The history as a window of its own, opened from the FM bar's More ▾ menu and (card #993 P5-3) the
 *  merge dialog's, which passes its own busy state and what an Undo makes stale. */
export function MergeHistoryDialog({ onClose, onUndone, disabled, onBeforeUndo, onBusy }: {
  onClose: () => void;
  onUndone: () => void;
  disabled?: boolean;
  onBeforeUndo?: () => void;
  onBusy?: (busy: boolean) => void;
}) {
  useEscape(onClose);
  return (
    <div data-print-hide className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50" onClick={onClose}>
      <div className="bg-slate-900 border border-slate-700 rounded-lg w-[min(48rem,95vw)] max-h-[85vh] overflow-y-auto p-5 space-y-3 text-sm text-slate-300" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Import history and Undo">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">Import history and Undo</h2>
          <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={onClose}>Close</button>
        </div>
        <p className="text-xs text-slate-400">Undo puts back what an import changed. Cells changed since the import are left as they are.</p>
        <MergeHistoryList onUndone={onUndone} disabled={disabled} onBeforeUndo={onBeforeUndo} onBusy={onBusy} />
      </div>
    </div>
  );
}
