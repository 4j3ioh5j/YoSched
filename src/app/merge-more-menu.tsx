"use client";

/**
 * Card #1018 L1: the Merge dialog's More ▾ menu, as the approved mockup draws it (template.html `.menu`,
 * m2.png): a link-styled "More ▾" and a small menu list. The list is portaled to document.body with a
 * fixed position, so the dialog's scrolling box can never clip it (the defect the screenshots found);
 * it opens below the button, right-aligned, and above it when there is no room below.
 * Esc closes the menu only and gives focus back to More ▾ (the dialog stays open: its Escape skips
 * while onOpenChange says open). A click outside, Tab, or choosing an item closes it and lets focus
 * move on normally (an item may open another dialog). In the React tree it stays inside the dialog,
 * so the dialog's stopPropagation still keeps a menu click from closing the dialog.
 */
import Link from "next/link";
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

export type MoreItem = {
  key: string;
  label: ReactNode;
  onSelect: () => void;
  disabled?: boolean;
  title?: string;
  /** A link (Saved layouts): rendered as one, onSelect runs on its click. */
  href?: string;
  /** Not in the mockup: shown after a divider, and only when the caller includes it. */
  extra?: boolean;
  /** A data-* attribute name (e.g. "data-merge-download") the item carries, for tests and trials. */
  data?: `data-${string}`;
};

type Rect = { top: number; bottom: number; left: number; right: number };
const EDGE = 8;

/** Where the menu goes: below the button, right edges aligned; above when it does not fit below and
 *  fits above (else the side with more room); always inside the viewport. */
export function placeMenu(anchor: Rect, menu: { width: number; height: number }, view: { width: number; height: number }, gap = 4): { top: number; left: number } {
  const below = anchor.bottom + gap;
  const above = anchor.top - gap - menu.height;
  const fitsBelow = below + menu.height <= view.height - EDGE;
  const fitsAbove = above >= EDGE;
  let top = fitsBelow || (!fitsAbove && view.height - anchor.bottom >= anchor.top) ? below : above;
  top = Math.max(EDGE, Math.min(top, view.height - EDGE - menu.height));
  const left = Math.max(EDGE, Math.min(anchor.right - menu.width, view.width - EDGE - menu.width));
  return { top, left };
}

const ITEM = "block w-full text-left px-2.5 py-[7px] rounded-md text-[13px] text-[#e2e8f0] hover:bg-[#334155] focus:bg-[#334155] focus:outline-none disabled:opacity-40 disabled:hover:bg-transparent disabled:cursor-default";

export function MergeMoreMenu(p: { items: readonly MoreItem[]; onOpen?: () => void; onOpenChange?: (open: boolean) => void; className?: string }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const cb = useRef({ onOpen: p.onOpen, onOpenChange: p.onOpenChange });
  useEffect(() => { cb.current = { onOpen: p.onOpen, onOpenChange: p.onOpenChange }; });

  const place = useCallback(() => {
    if (!btn.current || !menu.current) return;
    const r = menu.current.getBoundingClientRect();
    const next = placeMenu(btn.current.getBoundingClientRect(), { width: r.width, height: r.height }, { width: window.innerWidth, height: window.innerHeight });
    // Same place: keep the state, so the re-place after every render can't loop.
    setPos((cur) => (cur && cur.top === next.top && cur.left === next.left ? cur : next));
  }, []);

  useEffect(() => {
    if (!open) return;
    cb.current.onOpen?.();
    cb.current.onOpenChange?.(true);
    const down = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !btn.current?.contains(t)) setOpen(false);
    };
    document.addEventListener("mousedown", down);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    // Review warning on #7246: reads the menu starts add items (File details, Downloads…) or change
    // their text after it is placed; a taller menu must be placed again, or it runs off the screen.
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => place());
    if (menu.current) ro?.observe(menu.current);
    if (btn.current) ro?.observe(btn.current);
    return () => {
      ro?.disconnect();
      document.removeEventListener("mousedown", down);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      cb.current.onOpenChange?.(false);
    };
  }, [open, place]);

  // Placed before paint, then focus on the first item that can be chosen.
  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    place();
    menu.current?.querySelector<HTMLElement>("[role=menuitem]:not([disabled])")?.focus();
  }, [open, place]);
  // New items or a moved button (the dialog grew or shrank above it) arrive as a render: place again.
  useLayoutEffect(() => { if (open) place(); });

  const items = () => [...(menu.current?.querySelectorAll<HTMLElement>("[role=menuitem]:not([disabled])") ?? [])];
  const onKey = (e: KeyboardEvent) => {
    // The dialog's Escape (useEscape, a document listener) must not see this one: React's own listener
    // sits on the document too (app router root), so stop the others there and above.
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); e.nativeEvent.stopImmediatePropagation(); setOpen(false); btn.current?.focus(); return; }
    if (e.key === "Tab") { setOpen(false); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const all = items();
      const i = all.indexOf(document.activeElement as HTMLElement);
      const n = e.key === "ArrowDown" ? (i + 1) % all.length : (i - 1 + all.length) % all.length;
      all[n]?.focus();
    }
  };
  const pick = (it: MoreItem) => () => { setOpen(false); it.onSelect(); };
  const main = p.items.filter((i) => !i.extra);
  const extra = p.items.filter((i) => i.extra);
  const render = (it: MoreItem) => (
    <Fragment key={it.key}>
      {it.href
        ? <Link role="menuitem" href={it.href} className={ITEM} title={it.title} {...(it.data ? { [it.data]: "" } : {})} onClick={pick(it)}>{it.label}</Link>
        : <button type="button" role="menuitem" className={ITEM} disabled={it.disabled} title={it.title} {...(it.data ? { [it.data]: "" } : {})} onClick={pick(it)}>{it.label}</button>}
    </Fragment>
  );

  return (
    <>
      <button ref={btn} type="button" data-merge-more aria-haspopup="menu" aria-expanded={open}
        className={`${p.className ?? ""} text-[13px] text-[#93c5fd] hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-blue-500 rounded`}
        onClick={() => setOpen((o) => !o)}>More ▾</button>
      {open && typeof document !== "undefined" && createPortal(
        <div ref={menu} role="menu" data-merge-more-menu data-grid-keys-off onKeyDown={onKey}
          style={{ position: "fixed", top: pos?.top ?? -9999, left: pos?.left ?? -9999 }}
          className="z-[60] w-[230px] rounded-[10px] border border-[#475569] bg-[#1e293b] p-1.5 shadow-[0_12px_30px_rgba(0,0,0,.55)]">
          {main.map(render)}
          {extra.length > 0 && <div role="separator" className="my-1 h-px bg-[#334155]" />}
          {extra.map(render)}
        </div>,
        document.body,
      )}
    </>
  );
}
