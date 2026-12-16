"use client";

/**
 * Card #993 P5-2: the merge history and its Undo, one list shared by the Merge with a file dialog
 * (its "Merge history" section) and the orange FM bar's More ▾ menu (MergeHistoryDialog). Moved from
 * the dialog unchanged in what it sends and says. The list loads itself (again when `refresh`
 * changes); a reply for an older load, or for a closed list, is dropped. An Undo changes the
 * schedule: the host says what then happens (`onUndone`: the page reloads).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";

export type HistoryRun = { id: string; fileLabel: string; userName: string; fileName: string; rangeStart: string; rangeEnd: string; counts: { placed?: number; removed?: number; rejected?: number }; undoState: string; createdAt: string };

const BTN = "px-3 py-1.5 text-xs rounded disabled:opacity-40";

/** What the page says after an Undo, from the server's answer; null when there is nothing to say. */
export function undoNotes(b: { leftAlone?: unknown[]; agreedLeftAlone?: number; warnings?: string[] } | null): string | null {
  const notes: string[] = [];
  const left = b?.leftAlone?.length ?? 0;
  if (left) notes.push(`${left} cell${left === 1 ? " was" : "s were"} changed after the merge (or the person or shift was deleted) and left as they are.`);
  if (b?.agreedLeftAlone) notes.push(`${b.agreedLeftAlone} agreed value${b.agreedLeftAlone === 1 ? " was" : "s were"} left as they are (agreed again since, or the file was forgotten).`);
  if (b?.warnings?.length) notes.push(`The schedule now breaks these rules:\n${b.warnings.join("\n")}`);
  return notes.length ? notes.join("\n\n") : null;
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
    if (!window.confirm(`Undo the merge of ${run.fileLabel} (${run.rangeStart} to ${run.rangeEnd})? Cells changed since the merge are left as they are.`)) return;
    onBeforeUndo?.(); // the schedule it was read from changes (review #5771)
    setUndoing(true);
    onBusy?.(true);
    setError(null);
    try {
      const r = await fetch(`/api/schedule/merge/runs/${encodeURIComponent(run.id)}/undo`, { method: "POST" });
      const b = await r.json().catch(() => null);
      if (!mounted.current) return;
      if (!r.ok) { setError(b?.error ?? `The server answered ${r.status}.`); void load(); return; }
      const notes = undoNotes(b);
      if (notes) window.alert(notes);
      onUndone();
    } catch (e) {
      if (mounted.current) { setError(e instanceof Error ? e.message : "Undo failed."); void load(); }
    } finally {
      if (mounted.current) { setUndoing(false); onBusy?.(false); }
    }
  }

  return (
    <div data-merge-history>
      {error && <p className="text-xs text-red-400 mt-1">{error}</p>}
      {runs === null ? (!error && <p className="text-xs text-slate-500 mt-1">Loading…</p>) : runs.length === 0 ? <p className="text-xs text-slate-500 mt-1">No merges yet.</p> : (
        <table className="w-full text-xs mt-1">
          <tbody>
            {runs.map((h) => (
              <tr key={h.id} className="border-t border-slate-800">
                <td className="p-1">{new Date(h.createdAt).toLocaleString(undefined, { hour12: false })}</td>
                <td className="p-1">{h.fileLabel}</td>
                <td className="p-1">{h.rangeStart} to {h.rangeEnd}</td>
                <td className="p-1">{h.userName}</td>
                <td className="p-1">{(h.counts.placed ?? 0) + (h.counts.removed ?? 0)} cells{h.counts.rejected ? `, ${h.counts.rejected} rejected` : ""}</td>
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

/** The history as a window of its own, opened from the FM bar's More ▾ menu. */
export function MergeHistoryDialog({ onClose, onUndone }: { onClose: () => void; onUndone: () => void }) {
  useEscape(onClose);
  return (
    <div data-print-hide className="fixed inset-0 z-[60] flex items-center justify-center bg-black/50" onClick={onClose}>
      <div className="bg-slate-900 border border-slate-700 rounded-lg w-[min(48rem,95vw)] max-h-[85vh] overflow-y-auto p-5 space-y-3 text-sm text-slate-300" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="Merge history and Undo">
        <div className="flex items-center justify-between">
          <h2 className="text-base font-semibold text-slate-100">Merge history and Undo</h2>
          <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={onClose}>Close</button>
        </div>
        <p className="text-xs text-slate-400">Undo puts back what a merge changed. Cells changed since the merge are left as they are.</p>
        <MergeHistoryList onUndone={onUndone} />
      </div>
    </div>
  );
}
