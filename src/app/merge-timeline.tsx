"use client";

/**
 * Card #1030 S4: the File timeline — one file, one month: each import (when, by whom, the differences it
 * found, and what became of each), each decision (when, by whom), each export and its marking as saved,
 * oldest first. Read only (GET /api/schedule/merge/timeline). Opened from the FC bar's More ▾ (the month
 * on screen) and the Import dialog's More ▾ (its file and months). A reply for another file or month, or
 * one that comes after the window closed, is dropped (memory: async results bound to their context).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useEscape } from "@/lib/use-escape";
import { buttonClass } from "@/components/ui/button";
import { runCountsText } from "./merge-history";
import type { Timeline, TimelineCell, TimelineEvent } from "@/lib/merge-timeline";

export type TimelineReply = Timeline & { kept: { historyDays: number; fileDays: number } };
type Labels = { codeOf: (shiftTypeId: string) => string; initialsOf: (staffId: string) => string; nameOf: (staffId: string) => string };

const BTN = "px-3 py-1.5 text-xs rounded disabled:opacity-40";
const pad = (n: number) => String(n).padStart(2, "0");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2027-01" moved by n months. */
export function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}
export const monthLabel = (month: string) => { const [y, m] = month.split("-").map(Number); return `${MONTHS[m - 1] ?? "?"} ${y}`; };
const when = (iso: string) => new Date(iso).toLocaleString(undefined, { hour12: false });
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The same words the FC List uses for each kind of difference. */
export const CLASS_LABEL: Record<string, string> = {
  "file-only": "Changed in the file", "conflict": "YoSched changed it too", "yosched-only": "Only YoSched changed it",
  "first-sync": "First comparison", "in-file-conflict": "The file disagrees with itself",
};
const STATUS_LABEL: Record<string, string> = { pending: "Waiting", approved: "Approved", agreed: "Approved (already matched)", rejected: "Rejected", superseded: "Replaced by a newer import" };

/** A file value: a shift's code, blank, or the values a file that disagrees with itself gives. */
export function proposalText(p: unknown, codeOf: (id: string) => string): string {
  const v = p as { kind?: string; id?: string; values?: (string | null)[] } | null;
  if (v?.kind === "shift" && typeof v.id === "string") return codeOf(v.id);
  if (v?.kind === "none") return "blank";
  if (v?.kind === "options" && Array.isArray(v.values)) return v.values.map((x) => (x === null ? "blank" : codeOf(x))).join(" or ");
  return "?";
}

/** Who decided a cell and when, or why nobody is named. */
export function decidedText(c: TimelineCell): string {
  if (c.status === "pending") return "";
  const at = c.decidedAt ? when(c.decidedAt) : "";
  if (c.decidedBy) return `${at} · ${c.decidedBy}`;
  if (c.deciderGone) return `${at} · no longer in the history`;
  return at;
}

const FATE: Record<string, string> = {
  "open": "Waiting on the schedule (FC)", "not-current": "No longer current",
  "all-decided": "Everything decided", "replaced": "Replaced by a newer import of the file",
  "nothing-to-decide": "Nothing to decide", "closed": "Closed",
};
const undoText = (e: { undo: string; undoneAt: string | null }) => (e.undo === "full" ? ` · Undone ${e.undoneAt ? when(e.undoneAt) : ""}` : e.undo === "partial" ? ` · Partly undone ${e.undoneAt ? when(e.undoneAt) : ""}` : "");

/** One event's headline and details, as the list shows them. */
export function eventText(e: TimelineEvent): { title: string; detail: string } {
  switch (e.kind) {
    case "import": {
      const kinds = Object.entries(e.byClass).map(([k, n]) => `${CLASS_LABEL[k] ?? k}: ${n}`).join(", ");
      const out = Object.entries(e.byStatus).map(([k, n]) => `${STATUS_LABEL[k] ?? k}: ${n}`).join(", ");
      const parts = [
        `${plural(e.differences, "difference")} this month${kinds ? ` (${kinds})` : ""}`,
        ...(out ? [out] : []),
        ...(e.agreed ? [`${plural(e.agreed, "value")} already agreed`] : []),
        // Card #1038: the Show may have agreed some, but its agreement history is gone or was never recorded.
        ...(e.agreed === null ? ["already-agreed values unknown: agreement history is unavailable"] : []),
        ...(e.keptYosched ? [`${e.keptYosched} kept as YoSched has them (whole import)`] : []),
        ...(e.notImported ? [`${e.notImported} not imported (whole import)`] : []),
        `${FATE[e.fate] ?? e.fate}${e.fateAt ? ` ${when(e.fateAt)}` : ""}`,
      ];
      return { title: `Imported ${e.fileName} (${e.range.start} to ${e.range.end}) · ${e.by}`, detail: parts.join(" · ") };
    }
    case "decide":
      return {
        title: `Decided · ${e.by}${undoText(e)}`,
        detail: e.counts
          ? `${e.counts.approved} approved, ${e.counts.agreed} approved (already matched), ${e.counts.rejected} rejected this month`
          : `Whole import, as recorded: ${runCountsText(e.wholeImport ?? {})}`,
      };
    case "apply":
      return { title: `Imported straight into the schedule · ${e.by}${undoText(e)}`, detail: `${e.fileName} · ${plural(e.changed, "cell")} changed this month` };
    case "export":
      return {
        title: `Exported ${e.fileName} (${e.layout === "original" ? "the file's own layout" : "YoSched's layout"})`,
        detail: [
          `${e.range.start} to ${e.range.end}`, `${plural(e.cells, "cell")} this month`,
          e.saved === "automatically" ? `Marked as saved automatically ${e.savedAt ? when(e.savedAt) : ""} (its saved file was imported)`
            : e.saved === "by-hand" ? `Marked as saved ${e.savedAt ? when(e.savedAt) : ""}`
              : e.stampUndone ? "Not marked as saved (its automatic marking was undone)" : "Not marked as saved",
        ].join(" · "),
      };
    case "saved":
      return {
        title: `${e.automatic === true ? "Saved file imported: export marked as saved automatically" : e.automatic === false ? "Export marked as saved" : "Export marked as saved"} · ${e.by}${undoText(e)}`,
        detail: `${e.fileName} · ${runCountsText({ agreed: e.agreed, skipped: e.skipped })}`,
      };
  }
}

function Differences({ cells, labels }: { cells: readonly TimelineCell[]; labels: Labels }) {
  return (
    <table className="w-full text-xs mt-1" data-timeline-cells>
      <thead><tr className="text-left text-slate-500"><th className="p-1">Person</th><th className="p-1">Date</th><th className="p-1">YoSched then</th><th className="p-1">File</th><th className="p-1">Kind</th><th className="p-1">Outcome</th><th className="p-1">When · who</th></tr></thead>
      <tbody>
        {cells.map((c) => (
          <tr key={`${c.staffId}|${c.date}`} className="border-t border-slate-800">
            <td className="p-1" title={labels.nameOf(c.staffId)}>{labels.initialsOf(c.staffId)}</td>
            <td className="p-1">{c.date}</td>
            <td className="p-1">{c.yosched ? labels.codeOf(c.yosched) : "blank"}</td>
            <td className="p-1">{proposalText(c.proposal, labels.codeOf)}</td>
            <td className="p-1">{CLASS_LABEL[c.class] ?? c.class}</td>
            <td className="p-1">{STATUS_LABEL[c.status] ?? c.status}</td>
            <td className="p-1">{decidedText(c)}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function MergeTimelineDialog(p: Labels & {
  /** The file and month it opens on; null file = the first file listed. */
  fileId: string | null;
  month: string;
  onClose: () => void;
  /** For tests: the fetch used. */
  fetcher?: typeof fetch;
}) {
  const fetcher = p.fetcher ?? fetch;
  const [files, setFiles] = useState<{ id: string; name: string }[] | null>(null);
  const [fileId, setFileId] = useState<string | null>(p.fileId);
  const [month, setMonth] = useState(p.month);
  const [data, setData] = useState<TimelineReply | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const mounted = useRef(true);
  const seq = useRef(0);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; seq.current++; }; }, []);
  useEscape(p.onClose);

  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const r = await fetcher("/api/schedule/merge/timeline?files=1");
        const b = await r.json().catch(() => null);
        if (!live || !mounted.current) return;
        if (r.ok && Array.isArray(b?.files)) {
          const list = b.files as { id: string; name: string }[];
          setFiles(list);
          // Opened with no file, or one that is gone: the first file listed.
          setFileId((f) => (f && list.some((x) => x.id === f) ? f : list[0]?.id ?? null));
        } else setError(b?.error ?? `The server answered ${r.status}.`);
      } catch (e) {
        if (live && mounted.current) setError(e instanceof Error ? e.message : "Could not load the files.");
      }
    })();
    return () => { live = false; };
  }, [fetcher]);

  const load = useCallback(async (f: string, m: string) => {
    const my = ++seq.current;
    setData(null);
    setError(null);
    setOpen(new Set());
    try {
      const r = await fetcher(`/api/schedule/merge/timeline?fileId=${encodeURIComponent(f)}&month=${encodeURIComponent(m)}`);
      const b = await r.json().catch(() => null);
      // A reply for another file or month (or after close) is dropped.
      if (!mounted.current || my !== seq.current) return;
      if (r.ok && b && Array.isArray(b.events) && b.month === m) setData(b as TimelineReply);
      else setError(b?.error ?? `The server answered ${r.status}.`);
    } catch (e) {
      if (mounted.current && my === seq.current) setError(e instanceof Error ? e.message : "Could not load the timeline.");
    }
  }, [fetcher]);
  // eslint-disable-next-line react-hooks/set-state-in-effect
  useEffect(() => { if (fileId && files) void load(fileId, month); }, [fileId, month, files, load]);

  const toggle = (id: string) => setOpen((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const t = data?.truncated;
  const cut = t && (t.imports || t.runs || t.exports || t.cells);

  return (
    <div data-print-hide data-grid-keys-off className="fixed inset-0 z-[65] flex items-center justify-center bg-black/50" onClick={p.onClose}>
      <div className="bg-slate-900 border border-slate-700 rounded-lg w-[min(60rem,95vw)] max-h-[85vh] overflow-y-auto p-5 space-y-3 text-sm text-slate-300" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="File timeline" data-merge-timeline>
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-base font-semibold text-slate-100">File timeline</h2>
          <button type="button" className={`${BTN} bg-slate-700 text-slate-200`} onClick={p.onClose}>Close</button>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <label className="flex items-center gap-1">File
            <select aria-label="File" data-timeline-file className="bg-slate-800 border border-slate-600 rounded px-2 py-1" value={fileId ?? ""} disabled={!files?.length}
              onChange={(e) => setFileId(e.target.value || null)}>
              {(files ?? []).map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
            </select>
          </label>
          <button type="button" aria-label="Previous month" title="Previous month" data-timeline-prev className={`${BTN} bg-slate-700 text-slate-200`} onClick={() => setMonth((m) => shiftMonth(m, -1))}>‹</button>
          <span data-timeline-month className="min-w-[8rem] text-center text-slate-100">{monthLabel(month)}</span>
          <button type="button" aria-label="Next month" title="Next month" data-timeline-next className={`${BTN} bg-slate-700 text-slate-200`} onClick={() => setMonth((m) => shiftMonth(m, 1))}>›</button>
        </div>
        {error && <p className="text-xs text-red-400">{error}</p>}
        {files !== null && files.length === 0 && <p className="text-xs text-slate-500">No file has been imported yet.</p>}
        {fileId && files && !data && !error && <p className="text-xs text-slate-500">Loading…</p>}
        {data && (data.events.length === 0
          ? <p className="text-xs text-slate-500" data-timeline-empty>Nothing happened with {data.fileName} in {monthLabel(month)}.</p>
          : (
            <ol className="space-y-2" data-timeline-events>
              {data.events.map((e) => {
                const x = eventText(e);
                return (
                  <li key={`${e.kind}:${e.id}`} className="border-l-2 border-slate-700 pl-3" data-timeline-event={e.kind}>
                    <div className="text-xs text-slate-500">{when(e.at)}</div>
                    <div className="text-slate-100">{x.title}</div>
                    <div className="text-xs text-slate-400">{x.detail}</div>
                    {e.kind === "import" && e.cells.length > 0 && (
                      <>
                        <button type="button" className={`mt-1 ${buttonClass("secondary", "small")}`} aria-expanded={open.has(e.id)} data-timeline-toggle onClick={() => toggle(e.id)}>
                          {open.has(e.id) ? "Hide the differences" : `Show the differences (${e.cells.length})`}
                        </button>
                        {open.has(e.id) && <Differences cells={e.cells} labels={p} />}
                      </>
                    )}
                  </li>
                );
              })}
            </ol>
          ))}
        {cut && (
          <p className="text-xs text-amber-400" data-timeline-truncated>
            Only part of this month is listed:{t.imports ? " the latest 100 imports;" : ""}{t.runs ? " the latest 200 decisions and markings;" : ""}{t.exports ? " the latest 100 exports;" : ""}{t.cells ? " the first 5000 differences;" : ""} each listed event&apos;s counts are complete.
          </p>
        )}
        {data && (
          <p className="text-xs text-slate-500" data-timeline-kept>
            Imports, decisions and Undo are kept {data.kept.historyDays} days, exports {data.kept.fileDays} days (Settings › File import).
          </p>
        )}
      </div>
    </div>
  );
}
