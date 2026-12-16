"use client";

/**
 * Card #993 P5-2: the List panel under the orange FM bar (mockup M3). The bar's own rows
 * (listRows: the shown month's file changes in the shown columns), filtered All / Conflicts /
 * Warnings, each with ✓ / ✕. The host decides: ✓ / ✕ go through the bar's decision (same rules,
 * same confirmation), or open the cell's choice when it needs one. A click on a row goes to the cell.
 * It never traps focus; Esc inside it closes it.
 */
import { useState } from "react";
import { buttonClass } from "@/components/ui/button";
import { filterRows, listCounts, LIST_MAX, rowChange, type ListFilter, type ListRow } from "@/lib/file-merge-list";

const FILTERS: { id: ListFilter; label: string; title: string }[] = [
  { id: "all", label: "All", title: "Every file change of the month in the shown columns" },
  { id: "conflicts", label: "Conflicts", title: "Changes that need a choice: files that disagree, and changes made on both sides" },
  { id: "warnings", label: "Warnings", title: "Changes whose cell changed since they were shown, or that already match the file" },
];
const ICON = "w-6 h-6 rounded text-sm leading-none disabled:opacity-40";

/** "Mon D" from "YYYY-MM-DD", with the weekday. */
export function rowDate(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

export function MergeListPanel(p: {
  rows: readonly ListRow[];
  /** The read was cut short: the bar says so too. */
  truncated: boolean;
  busy: boolean;
  codeOf: (id: string) => string;
  nameOf: (staffId: string) => string;
  onAct: (row: ListRow, action: "approve" | "reject") => void;
  onGo: (row: ListRow) => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState<ListFilter>("all");
  const counts = listCounts(p.rows);
  const shown = filterRows(p.rows, filter);
  const listed = shown.slice(0, LIST_MAX);
  return (
    <div data-print-hide data-merge-list data-grid-keys-off className="px-6 py-2 border-b border-orange-800 bg-slate-900/95 shrink-0 max-h-72 overflow-y-auto"
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); p.onClose(); } }}>
      <div className="flex items-center gap-3 mb-1">
        <span className="text-sm font-semibold text-orange-200">Changes from the file</span>
        {FILTERS.map((f) => (
          <button key={f.id} type="button" data-list-filter={f.id} aria-pressed={filter === f.id} title={f.title}
            className={`text-xs rounded-full px-2 py-0.5 ${filter === f.id ? "bg-orange-800 text-orange-50" : "bg-slate-800 text-slate-300 hover:bg-slate-700"}`}
            onClick={() => setFilter(f.id)}>
            {f.label} {counts[f.id]}
          </button>
        ))}
        <button type="button" className={`ml-auto ${buttonClass("secondary", "icon")}`} aria-label="Close the list" title="Close the list (Esc)" onClick={p.onClose}>✕</button>
      </div>
      {p.truncated && <p className="text-xs text-amber-300">Too many to show at once: only the first ones are listed.</p>}
      {listed.length === 0 ? (
        <p className="text-xs text-slate-400">{filter === "all" ? "No file changes in the shown columns this month." : "None."}</p>
      ) : (
        <table className="w-full text-xs">
          <tbody>
            {listed.map((r) => (
              <tr key={r.key} data-list-row={r.key} className="border-t border-slate-800 hover:bg-slate-800/60 cursor-pointer" onClick={() => p.onGo(r)}>
                <td className="p-1 text-slate-200">{p.nameOf(r.staffId)}</td>
                <td className="p-1 text-slate-300">{rowDate(r.date)}</td>
                <td className="p-1 text-orange-300 font-mono">{rowChange(r, p.codeOf)}</td>
                <td className={`p-1 ${r.choice.approve ? "text-red-300" : r.warning ? "text-amber-300" : "text-slate-400"}`}>{r.reason}</td>
                <td className="p-1 text-right whitespace-nowrap space-x-1">
                  <button type="button" data-list-approve aria-label={r.choice.approve ? "Choose the value" : "Take the file's value"} className={`${ICON} bg-green-800 hover:bg-green-700 text-green-50`} disabled={p.busy}
                    title={r.choice.approve ? "Needs a choice: opens it" : "Take the file's value"} onClick={(e) => { e.stopPropagation(); p.onAct(r, "approve"); }}>✓</button>
                  <button type="button" data-list-reject aria-label={r.choice.reject ? "Choose the value" : "Keep YoSched's value"} className={`${ICON} bg-red-900 hover:bg-red-800 text-red-50`} disabled={p.busy}
                    title={r.choice.reject ? "Needs a choice: opens it" : "Keep YoSched's value"} onClick={(e) => { e.stopPropagation(); p.onAct(r, "reject"); }}>✕</button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {shown.length > LIST_MAX && <p className="text-xs text-slate-400 mt-1">Listing the first {LIST_MAX} of {shown.length}. Approve or reject these, and the rest follow.</p>}
    </div>
  );
}
