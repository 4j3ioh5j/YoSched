// Card #1018 L5 (mockup M3 rev 6): where the floating FM List box sits. Pure: viewport pixels in,
// a box out. Whatever was stored or dragged, the box shown keeps its title bar reachable: never above
// the top, never below the bottom, and at least a grab's width of it on screen sideways.

export type Box = { x: number; y: number; w: number; h: number };
export type Viewport = { w: number; h: number };

/** The smallest box (px). */
export const BOX_MIN = { w: 300, h: 160 } as const;
/** The title bar's height (px): the part that must stay reachable. */
export const TITLE_H = 40;
/** How much of the title bar stays on screen sideways (px). */
const GRAB = 80;
/** The gap kept around the box when it is as big as the window (px). */
const MARGIN = 16;
const DEFAULT_W = 380;
const DEFAULT_H = 360;
const RIGHT_GAP = 28;

const finite = (...n: number[]) => n.every((v) => typeof v === "number" && Number.isFinite(v));
const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), Math.max(lo, hi));

/** The box shown in this window; null when any number is not finite. Never changes its input. */
export function clampBox(b: Box, vp: Viewport): Box | null {
  if (!finite(b.x, b.y, b.w, b.h, vp.w, vp.h)) return null;
  const maxW = Math.max(1, vp.w - MARGIN);
  const maxH = Math.max(1, vp.h - MARGIN);
  // A window smaller than the smallest box: the box fills it (the window wins over the minimum).
  const w = Math.min(Math.max(b.w, BOX_MIN.w), maxW);
  const h = Math.min(Math.max(b.h, BOX_MIN.h), maxH);
  const grab = Math.min(GRAB, w);
  const x = vp.w < BOX_MIN.w + MARGIN ? 0 : clamp(b.x, grab - w, vp.w - grab);
  const y = vp.h < BOX_MIN.h + MARGIN ? 0 : clamp(b.y, 0, vp.h - TITLE_H);
  return { x, y, w, h };
}

/** Where it opens the first time: at the right, just under the orange bar (the mockup). */
export function defaultBox(vp: Viewport, barBottom: number): Box {
  const top = Number.isFinite(barBottom) ? barBottom : 56;
  const y = top + 8;
  const b: Box = { x: vp.w - DEFAULT_W - RIGHT_GAP, y, w: DEFAULT_W, h: Math.max(BOX_MIN.h, Math.min(DEFAULT_H, vp.h - y - MARGIN)) };
  return clampBox(b, vp) ?? b;
}

/** The stored place, when it is four finite numbers with a positive size; anything else: none. */
export function parseStoredBox(text: string | null | undefined): Box | null {
  if (!text) return null;
  let v: unknown;
  try { v = JSON.parse(text); } catch { return null; }
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const n = [o.x, o.y, o.w, o.h];
  if (!n.every((x) => typeof x === "number" && Number.isFinite(x))) return null;
  const [x, y, w, h] = n as number[];
  if (w <= 0 || h <= 0) return null;
  return { x, y, w, h };
}

/** Moved by the pointer's travel since the drag started (from the box at that moment). */
export function moveBy(start: Box, dx: number, dy: number, vp: Viewport): Box {
  return clampBox({ ...start, x: start.x + dx, y: start.y + dy }, vp) ?? start;
}

/** Resized from the bottom-right corner: not below the smallest size, not past the window's edge. */
export function resizeBy(start: Box, dw: number, dh: number, vp: Viewport): Box {
  const w = Math.min(start.w + dw, Math.max(BOX_MIN.w, vp.w - start.x));
  const h = Math.min(start.h + dh, Math.max(BOX_MIN.h, vp.h - start.y));
  return clampBox({ ...start, w, h }, vp) ?? start;
}
