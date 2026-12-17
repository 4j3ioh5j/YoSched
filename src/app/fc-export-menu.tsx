"use client";

/**
 * Card #1030 S2: Export ▾ on the orange FC bar. "Export" opens the Export dialog for the month on
 * screen (the remembered layout and format); ▾ "In the original file's layout…" opens it with that
 * layout chosen, the workbook of this visit's import prefilled when the page holds one. A plain
 * <details> menu like More ▾: it closes on a click outside it, on Esc (focus back on ▾) and when an item is
 * chosen; it never takes the grid's keys.
 */
import { useEffect, useRef, useState } from "react";
import { buttonClass } from "@/components/ui/button";

const ITEM = "block w-full text-left px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-700";

export function FcExportMenu(p: { onExport: () => void; onExportOriginal: () => void;
  /** The host keeps grid keys off while the menu is open; told false again when it closes or unmounts. */
  onOpenChange?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDetailsElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  const onOpenChangeRef = useRef(p.onOpenChange);
  useEffect(() => { onOpenChangeRef.current = p.onOpenChange; });
  useEffect(() => {
    if (!open) return;
    onOpenChangeRef.current?.(true);
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    // Review #7400 W2: Escape gives focus back to ▾, so a keyboard user is not left on a removed item.
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); setOpen(false); summaryRef.current?.focus(); } };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); onOpenChangeRef.current?.(false); };
  }, [open]);
  const pick = (f: () => void) => () => { setOpen(false); f(); };
  return (
    <span data-fc-export className="relative inline-flex">
      <button type="button" data-fc-export-open data-grid-keys-off className={buttonClass("secondary", "small")}
        title="Export the month on screen (Excel or PDF)" onClick={() => { setOpen(false); p.onExport(); }}>Export</button>
      <details ref={ref} data-fc-export-more data-grid-keys-off className="relative" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
        <summary ref={summaryRef} className={`list-none cursor-pointer ${buttonClass("secondary", "small")}`} aria-label="More ways to export" title="More ways to export">▾</summary>
        <div role="menu" className="absolute right-0 z-[55] mt-1 w-72 rounded border border-slate-700 bg-slate-800 py-1 shadow-lg">
          <button type="button" role="menuitem" data-fc-export-original className={ITEM}
            title="YoSched's values written into the workbook's own layout" onClick={pick(p.onExportOriginal)}>In the original file&apos;s layout…</button>
        </div>
      </details>
    </span>
  );
}
