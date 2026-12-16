"use client";

/**
 * Card #993: the bar under the toolbar where file changes (FM, orange) are decided on the
 * schedule; slice P6 gives requests (RQ, violet) the same bar. Built like the Live banner: what is
 * waiting on the left, the actions and Done on the right. Never printed.
 */
import type { ReactNode } from "react";

export type BarTone = "file" | "requests";

// The actions look the same in both tones (card #719: written out, so every button reads as one).
const APPROVE = "px-3 py-1 text-sm rounded transition-colors disabled:opacity-40 bg-green-700 hover:bg-green-600 text-green-50";
const REJECT = "px-3 py-1 text-sm rounded transition-colors disabled:opacity-40 bg-red-800 hover:bg-red-700 text-red-50";
const DONE = "px-3 py-1 text-sm rounded transition-colors bg-slate-700 hover:bg-slate-600 text-slate-200";

const TONES: Record<BarTone, { wrap: string; lead: string; pill: string; warn: string }> = {
  file: {
    wrap: "bg-orange-950/50 border-orange-800",
    lead: "text-orange-200",
    pill: "bg-orange-900/70 text-orange-100",
    warn: "bg-red-900/70 text-red-100",
  },
  requests: {
    wrap: "bg-violet-950/50 border-violet-800",
    lead: "text-violet-200",
    pill: "bg-violet-900/70 text-violet-100",
    warn: "bg-red-900/70 text-red-100",
  },
};

export type BarButton = { label: string; enabled: boolean; title: string; onClick: () => void };

export function ScheduleApprovalBar(p: {
  tone: BarTone;
  /** What is waiting, e.g. the file name and month. */
  lead: ReactNode;
  pills: { text: string; warn?: boolean; title?: string }[];
  /** A plain line after the pills (a scope note, a read in progress, a failure). */
  note?: ReactNode;
  /** Card #993 P5-2: more controls before Approve (the file bar's List and More ▾). */
  extra?: ReactNode;
  approve?: BarButton;
  reject?: BarButton;
  doneTitle: string;
  onDone: () => void;
}) {
  const t = TONES[p.tone];
  return (
    <div data-print-hide data-approval-bar={p.tone} className={`px-6 py-2 border-b shrink-0 ${t.wrap}`}>
      <div className="flex items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0 flex-wrap">
          <span className={`text-sm font-semibold ${t.lead}`}>{p.lead}</span>
          {p.pills.map((x) => (
            <span key={x.text} title={x.title} className={`text-xs rounded-full px-2 py-0.5 ${x.warn ? t.warn : t.pill}`}>{x.text}</span>
          ))}
          {p.note && <span className="text-xs text-slate-300">{p.note}</span>}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {p.extra}
          {p.approve && (
            <button onClick={p.approve.onClick} disabled={!p.approve.enabled} title={p.approve.title} className={APPROVE}>
              {p.approve.label}
            </button>
          )}
          {p.reject && (
            <button onClick={p.reject.onClick} disabled={!p.reject.enabled} title={p.reject.title} className={REJECT}>
              {p.reject.label}
            </button>
          )}
          <button onClick={p.onDone} title={p.doneTitle} className={DONE}>Done</button>
        </div>
      </div>
    </div>
  );
}
