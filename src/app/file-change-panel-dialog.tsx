"use client";

/**
 * Card #648 slice 4: the panel for one schedule cell's file changes (opened by clicking its FM
 * mark). It shows the last agreed value, YoSched's value now and each file's value, and one button
 * per choice (the model, src/lib/file-change-panel.ts, says what each sends). The grid owns its
 * state: it closes it on Escape, Live mode, a month change, FM off and a mark that is gone.
 */
import type { PanelAction, PanelModel } from "@/lib/file-change-panel";
import { buttonClass } from "@/components/ui/button";

type Props = {
  model: PanelModel;
  /** The person and day, as the page shows them. */
  where: string;
  busy: boolean;
  message: string | null;
  onAction: (a: PanelAction) => void;
  onClose: () => void;
};

export function FileChangePanelDialog({ model, where, busy, message, onAction, onClose }: Props) {
  return (
    <div data-print-hide className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={model.title}
        onClick={(e) => e.stopPropagation()}
        className="bg-slate-800 border border-orange-500/60 rounded-lg shadow-2xl w-[440px] max-h-[85vh] flex flex-col"
      >
        <div className="flex items-center gap-2 px-5 py-3 border-b border-slate-700">
          <h2 className="text-sm font-semibold text-orange-200 flex-1">{model.title}</h2>
          <button onClick={onClose} className={buttonClass("secondary", "icon")} aria-label="Close" title="Close">×</button>
        </div>
        <div className="px-5 py-3 overflow-y-auto text-sm text-slate-300">
          <p className="text-xs text-slate-400 mb-2">{where}</p>
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
            {model.lines.map((l, i) => (
              <div key={i} className="contents">
                <dt className={i < 2 ? "text-slate-400" : "text-orange-300"}>{l.label}</dt>
                <dd className="font-semibold">{l.value}</dd>
              </div>
            ))}
          </dl>
          {model.notice && <p role="status" className="mt-3 text-amber-300 text-xs">{model.notice}</p>}
          {message && <p role="alert" className="mt-3 text-amber-300 text-xs">{message}</p>}
        </div>
        <div className="flex flex-wrap justify-end gap-2 px-5 py-3 border-t border-slate-700">
          {model.actions.map((a) => (
            <button
              key={a.id}
              disabled={busy}
              onClick={() => onAction(a)}
              className={[
                "px-3 py-1 text-sm rounded disabled:opacity-40",
                a.id === "keep" ? "bg-slate-600 hover:bg-slate-500 text-slate-100" : "bg-orange-700 hover:bg-orange-600 text-orange-50",
              ].join(" ")}
            >
              {a.label}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

type GroupRow = { key: string; who: string; change: string; tip: string };

/**
 * Card #648 slice 5: one column cell or date row can carry several people's file changes (their
 * own columns are hidden in the collapsed view). This lists each person's change; Decide opens
 * that person's conflict panel. The grid closes it like the panel (Escape, Live, a month change,
 * FM off, no change left there).
 */
export function FileChangeGroupDialog({ title, rows, onPick, onClose }: { title: string; rows: GroupRow[]; onPick: (key: string) => void; onClose: () => void }) {
  return (
    <div data-print-hide className="fixed inset-0 z-50 flex items-center justify-center bg-black/50" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onClick={(e) => e.stopPropagation()}
        className="bg-slate-800 border border-orange-500/60 rounded-lg shadow-2xl w-[440px] max-h-[85vh] flex flex-col"
      >
        <div className="flex items-center gap-2 px-5 py-3 border-b border-slate-700">
          <h2 className="text-sm font-semibold text-orange-200 flex-1">{title}</h2>
          <button onClick={onClose} className={buttonClass("secondary", "icon")} aria-label="Close" title="Close">×</button>
        </div>
        <ul className="px-5 py-3 overflow-y-auto text-sm text-slate-300 space-y-2">
          {rows.map((r) => (
            <li key={r.key} className="flex items-center gap-3" title={r.tip}>
              <span className="font-semibold w-12">{r.who}</span>
              <span className="flex-1 text-orange-300">{r.change}</span>
              <button onClick={() => onPick(r.key)} className="px-3 py-1 text-sm rounded bg-orange-700 hover:bg-orange-600 text-orange-50">Decide</button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
