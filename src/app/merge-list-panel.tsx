"use client";

/**
 * Card #993 P5-2: the List of the orange FM bar (mockup M3). The bar's own rows (listRows: the shown
 * month's file changes in the shown columns), filtered All / Conflicts / Warnings, each with ✓ / ✕.
 * The host decides: ✓ / ✕ go through the bar's decision (same rules, same confirmation), or open the
 * cell's choice when it needs one. A click on a row goes to the cell. It never traps focus; Esc inside
 * it closes it.
 *
 * Card #1018 L5 (mockup M3 rev 6): a floating box over the schedule instead of a strip that pushed it
 * down. Drag the title bar to move it, the corner to resize it; the place is remembered per browser
 * (and per schedule) and always kept on screen (src/lib/list-box-geometry.ts). Not modal: the schedule
 * under it scrolls and takes clicks.
 */
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { buttonClass } from "@/components/ui/button";
import { filterRows, listCounts, LIST_MAX, PLAIN_REASON, rowParts, type ListFilter, type ListRow } from "@/lib/file-merge-list";
import { clampBox, defaultBox, moveBy, parseStoredBox, resizeBy, type Box, type Viewport } from "@/lib/list-box-geometry";
import { schedGet, schedSet } from "@/lib/sched-storage";

const FILTERS: { id: ListFilter; label: string; title: string }[] = [
  { id: "all", label: "All", title: "Every file change of the month in the shown columns" },
  { id: "conflicts", label: "Conflicts", title: "Changes that need a choice: files that disagree, and changes made on both sides" },
  { id: "warnings", label: "Warnings", title: "Changes whose cell changed since they were shown, or that already match the file" },
];
const ICON = "w-6 h-6 shrink-0 inline-flex items-center justify-center rounded-md text-xs font-extrabold leading-none disabled:opacity-40";
/** Where the box's place is kept (per schedule, through schedGet / schedSet). */
export const LIST_BOX_KEY = "yosched:fmListBox";
/** Under the orange bar when it can't be measured. */
const BAR_FALLBACK = 56;

/** "Mon D" from "YYYY-MM-DD", with the weekday. */
export function rowDate(date: string): string {
  const d = new Date(`${date}T00:00:00Z`);
  return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric", timeZone: "UTC" });
}

const store = (): Storage | null => { try { return typeof window === "undefined" ? null : window.localStorage; } catch { return null; } };
const viewport = (): Viewport => ({ w: window.innerWidth, h: window.innerHeight });

type Drag = { kind: "move" | "resize"; pointerId: number; x0: number; y0: number; start: Box; vp: Viewport };

export function MergeListPanel(p: {
  rows: readonly ListRow[];
  /** The read was cut short: the bar says so too. */
  truncated: boolean;
  busy: boolean;
  codeOf: (id: string) => string;
  /** The person's initials, shown on the row. */
  initialsOf: (staffId: string) => string;
  /** The person's full name, in the row's tooltip. */
  nameOf: (staffId: string) => string;
  onAct: (row: ListRow, action: "approve" | "reject") => void;
  onGo: (row: ListRow) => void;
  onClose: () => void;
}) {
  const [filter, setFilter] = useState<ListFilter>("all");
  // The place the user chose (stored); null = the default place. What is shown is this, kept on screen
  // in the current window: a window that shrinks never rewrites it, so the box goes back when it grows.
  const [chosen, setChosen] = useState<Box | null>(null);
  const [vp, setVp] = useState<Viewport | null>(null);
  const [barBottom, setBarBottom] = useState(BAR_FALLBACK);
  // The box while a drag is under way (shown instead of the chosen place); kept until the drag ends.
  const [live, setLive] = useState<Box | null>(null);
  const drag = useRef<Drag | null>(null);
  const liveRef = useRef<Box | null>(null);

  // Read once when the box opens (it is mounted only while open), never in a useState initializer
  // (the server render has no storage: card 343's hydration rule).
  useEffect(() => {
    let saved: Box | null = null;
    try { saved = parseStoredBox(schedGet(store(), LIST_BOX_KEY)); } catch { /* private mode: the default place */ }
    setChosen(saved);
    const bar = document.querySelector('[data-approval-bar="file"]')?.getBoundingClientRect();
    setBarBottom(bar && Number.isFinite(bar.bottom) ? bar.bottom : BAR_FALLBACK);
    setVp(viewport());
    const onResize = () => setVp(viewport());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  const shownBox = live ?? (vp ? clampBox(chosen ?? defaultBox(vp, barBottom), vp) : null);

  const startDrag = (kind: Drag["kind"]) => (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || drag.current || !shownBox || !vp) return;
    // A press on the ✕ (or any button in the title bar) is a click, never a drag.
    if (e.target instanceof Element && e.target.closest("button")) return;
    e.preventDefault();
    try { e.currentTarget.setPointerCapture(e.pointerId); } catch { /* no capture: the drag still ends on pointerup */ }
    drag.current = { kind, pointerId: e.pointerId, x0: e.clientX, y0: e.clientY, start: shownBox, vp: viewport() };
    liveRef.current = shownBox;
    setLive(shownBox);
  };
  const onDragMove = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    const dx = e.clientX - d.x0, dy = e.clientY - d.y0;
    const next = d.kind === "move" ? moveBy(d.start, dx, dy, d.vp) : resizeBy(d.start, dx, dy, d.vp);
    liveRef.current = next;
    setLive(next);
  };
  // pointerup, pointercancel and a lost capture all end it (a drag never stays stuck on). The place is
  // written here only, once per drag.
  const endDrag = (e: ReactPointerEvent<HTMLElement>) => {
    const d = drag.current;
    if (!d || e.pointerId !== d.pointerId) return;
    drag.current = null;
    const b = liveRef.current;
    liveRef.current = null;
    setLive(null);
    if (!b) return;
    setChosen(b);
    try { schedSet(store(), LIST_BOX_KEY, JSON.stringify(b)); } catch { /* private mode / quota: kept for this visit only */ }
  };

  const counts = listCounts(p.rows);
  const shown = filterRows(p.rows, filter);
  const listed = shown.slice(0, LIST_MAX);
  return (
    <div data-print-hide data-merge-list data-grid-keys-off className={`fixed z-30 flex flex-col bg-[#0f172a] border border-[#475569] rounded-[10px] shadow-[0_18px_44px_rgba(0,0,0,0.65)] text-[13px] text-slate-200 ${live ? "select-none" : ""}`}
      style={shownBox ? { left: shownBox.x, top: shownBox.y, width: shownBox.w, height: shownBox.h } : { visibility: "hidden", left: 0, top: 0 }}
      role="dialog" aria-modal="false" aria-label="Changes from the file"
      onKeyDown={(e) => { if (e.key === "Escape") { e.stopPropagation(); p.onClose(); } }}>
      <div data-list-titlebar className="flex items-center gap-2 px-3 py-[6px] min-h-[40px] border-b border-[#334155] bg-[#111827] rounded-t-[10px] cursor-move touch-none shrink-0"
        title="Drag to move" onPointerDown={startDrag("move")} onPointerMove={onDragMove}
        onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag}>
        <span className="text-[#64748b] tracking-[-2px]" aria-hidden>⠿⠿</span>
        <span className="text-sm font-bold text-slate-100">Changes from the file</span>
        <button type="button" className={`ml-auto ${buttonClass("secondary", "icon")}`} aria-label="Close the list" title="Close the list (Esc)" onClick={p.onClose}>✕</button>
      </div>
      <div className="flex flex-wrap gap-[5px] px-3 pt-2.5 pb-2 shrink-0">
        {FILTERS.map((f) => (
          <button key={f.id} type="button" data-list-filter={f.id} aria-pressed={filter === f.id} title={f.title}
            className={`rounded-full border px-3 py-[5px] text-[13px] ${filter === f.id ? "bg-[#1d4ed8] border-[#3b82f6] text-white font-semibold" : "bg-[#1e293b] border-[#334155] text-[#cbd5e1] hover:bg-slate-700"}`}
            onClick={() => setFilter(f.id)}>
            {f.label} {counts[f.id]}
          </button>
        ))}
      </div>
      <div className="flex-1 min-h-0 overflow-y-auto px-3 pb-3.5">
        {p.truncated && <p className="text-xs text-amber-300 py-1">Too many to show at once: only the first ones are listed.</p>}
        {listed.length === 0 ? (
          <p className="text-xs text-slate-400 py-1">{filter === "all" ? "No file changes in the shown columns this month." : "None."}</p>
        ) : listed.map((r) => {
          const v = rowParts(r, p.codeOf);
          return (
            <div key={r.key} data-list-row={r.key} title={r.reason} className="flex items-center gap-2 px-1.5 py-[7px] border-b border-slate-800 hover:bg-slate-800/60 cursor-pointer" onClick={() => p.onGo(r)}>
              <span className="w-[34px] shrink-0 font-bold" title={p.nameOf(r.staffId)}>{p.initialsOf(r.staffId)}</span>
              <span className="w-[84px] shrink-0 text-slate-400 whitespace-nowrap">{rowDate(r.date)}</span>
              <span className="flex-1 min-w-0">
                <s className="text-[#64748b]">{v.now}</s> → <b className="text-[#fdba74]">{v.next}</b>
                {r.reason && r.reason !== PLAIN_REASON && <span className={r.choice.approve ? "text-red-300" : r.warning ? "text-amber-300" : "text-slate-400"}> · {r.reason}</span>}
              </span>
              <button type="button" data-list-approve aria-label={r.choice.approve ? "Choose the value" : "Take the file's value"} className={`${ICON} bg-[#14532d] hover:bg-green-800 text-[#bbf7d0]`} disabled={p.busy}
                title={r.choice.approve ? "Needs a choice: opens it" : "Take the file's value"} onClick={(e) => { e.stopPropagation(); p.onAct(r, "approve"); }}>✓</button>
              <button type="button" data-list-reject aria-label={r.choice.reject ? "Choose the value" : "Keep YoSched's value"} className={`${ICON} bg-[#450a0a] hover:bg-red-900 text-[#fecaca]`} disabled={p.busy}
                title={r.choice.reject ? "Needs a choice: opens it" : "Keep YoSched's value"} onClick={(e) => { e.stopPropagation(); p.onAct(r, "reject"); }}>✕</button>
            </div>
          );
        })}
        {shown.length > LIST_MAX && <p className="text-xs text-slate-400 mt-1">Listing the first {LIST_MAX} of {shown.length}. Approve or reject these, and the rest follow.</p>}
      </div>
      <div data-list-resize aria-hidden title="Drag to resize" className="absolute right-[3px] bottom-[3px] w-3.5 h-3.5 cursor-nwse-resize touch-none"
        style={{ background: "linear-gradient(135deg, transparent 50%, #64748b 50%, #64748b 58%, transparent 58%, transparent 70%, #64748b 70%, #64748b 78%, transparent 78%)" }}
        onPointerDown={startDrag("resize")} onPointerMove={onDragMove}
        onPointerUp={endDrag} onPointerCancel={endDrag} onLostPointerCapture={endDrag} />
    </div>
  );
}
