"use client";

import type { GraphNormalize } from "@/lib/graph/spec";

const OPTIONS: { per: GraphNormalize; label: string }[] = [
  { per: "raw", label: "Raw" },
  { per: "fte", label: "Per 1.0 FTE" },
  { per: "unallocated", label: "Per 1.0 unallocated FTE" },
];

/** Card #1327: what the charts divide counts by. The unallocated view also changes the averages and z-scores. */
export function CountsPicker({ value, onChange }: { value: GraphNormalize; onChange: (per: GraphNormalize) => void }) {
  return (
    <div className="flex items-center gap-2" role="group" aria-label="Counts">
      <span className="text-xs text-slate-500 w-16">Counts</span>
      <div className="flex rounded overflow-hidden border border-slate-700">
        {OPTIONS.map((o) => (
          <button
            key={o.per}
            onClick={() => onChange(o.per)}
            aria-pressed={value === o.per}
            className={`px-2.5 py-1 text-[11px] transition-colors border-r border-slate-700 last:border-r-0 ${value === o.per ? "bg-blue-600/30 text-blue-300" : "bg-slate-800 text-slate-400 hover:bg-slate-700"}`}
          >
            {o.label}
          </button>
        ))}
      </div>
    </div>
  );
}
