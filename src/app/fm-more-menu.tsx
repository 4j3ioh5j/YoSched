"use client";

/**
 * Card #993 P5-2: the More ▾ menu on the orange FM bar. Pairings… (moved from the bar's note line),
 * Download the merged file (enabled while the page holds a Show's form), Merge history and Undo,
 * and a link to the saved layouts in Settings › File merge. A plain <details> menu: it closes on a
 * click outside it, on Esc and when an item is chosen; it never takes the grid's keys.
 */
import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import { buttonClass } from "@/components/ui/button";
import { useSchedHref } from "./schedule-providers";

export type MoreDownload = { enabled: boolean; label: string; title: string; onClick: () => void };

const ITEM = "block w-full text-left px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-700 disabled:opacity-40 disabled:hover:bg-transparent";

export function FmMoreMenu(p: { onPairings: () => void; download: MoreDownload; onHistory: () => void; onOpen?: () => void;
  /** Card #1029: the Spreadsheet connector dialog. */
  onConnector?: () => void;
  /** The host keeps grid keys off while the menu is open; told false again when it closes or unmounts. */
  onOpenChange?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDetailsElement>(null);
  const schedHref = useSchedHref();
  const onOpenRef = useRef(p.onOpen);
  const onOpenChangeRef = useRef(p.onOpenChange);
  useEffect(() => { onOpenRef.current = p.onOpen; onOpenChangeRef.current = p.onOpenChange; });
  useEffect(() => {
    if (!open) return;
    onOpenRef.current?.();
    onOpenChangeRef.current?.(true);
    const down = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    const key = (e: KeyboardEvent) => { if (e.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => { document.removeEventListener("mousedown", down); document.removeEventListener("keydown", key); onOpenChangeRef.current?.(false); };
  }, [open]);
  const pick = (f: () => void) => () => { setOpen(false); f(); };
  return (
    <details ref={ref} data-fm-more data-grid-keys-off className="relative" open={open} onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}>
      <summary className={`list-none cursor-pointer ${buttonClass("secondary", "small")}`} title="More for the file merge">More ▾</summary>
      <div role="menu" className="absolute right-0 z-[55] mt-1 w-80 rounded border border-slate-700 bg-slate-800 py-1 shadow-lg">
        <button type="button" role="menuitem" data-fm-pairings className={ITEM} title="The codes and names Merge with a file remembers, and what each is read as" onClick={pick(p.onPairings)}>Pairings…</button>
        <button type="button" role="menuitem" data-fm-download className={ITEM} disabled={!p.download.enabled} title={p.download.title} onClick={pick(p.download.onClick)}>{p.download.label}</button>
        <button type="button" role="menuitem" data-fm-history className={ITEM} title="The merges made, and Undo" onClick={pick(p.onHistory)}>Merge history and Undo</button>
        {p.onConnector && <button type="button" role="menuitem" data-fm-connector className={ITEM} title="Keys that let an Excel macro reach this schedule" onClick={pick(p.onConnector)}>Spreadsheet connector…</button>}
        <Link role="menuitem" data-fm-layouts className={ITEM} href={schedHref("/settings#file-merge")} title="Settings › File Merge: the saved column layouts" onClick={() => setOpen(false)}>Saved layouts</Link>
      </div>
    </details>
  );
}
