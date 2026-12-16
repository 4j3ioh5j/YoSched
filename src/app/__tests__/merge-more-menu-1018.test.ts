import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { placeMenu } from "../merge-more-menu";

// Card #1018 L1: the More ▾ menu is portaled with a fixed position, so the dialog's scrolling box can't
// clip it (the screenshot defect). placeMenu keeps it inside the viewport: below the button, right
// edges aligned, above when it doesn't fit below.

const view = { width: 1200, height: 900 };
const menu = { width: 230, height: 160 };
const btn = (top: number, right = 900) => ({ top, bottom: top + 20, left: right - 60, right });

describe("placeMenu", () => {
  it("below the button, right-aligned", () => {
    expect(placeMenu(btn(100), menu, view)).toEqual({ top: 124, left: 670 });
  });
  it("above when it doesn't fit below", () => {
    expect(placeMenu(btn(800), menu, view)).toEqual({ top: 800 - 4 - 160, left: 670 });
  });
  it("fits neither way: the side with more room, clamped inside the viewport", () => {
    const tall = { width: 230, height: 880 };
    const p = placeMenu(btn(300), tall, view);
    expect(p.top).toBeGreaterThanOrEqual(8);
    expect(p.top + tall.height).toBeLessThanOrEqual(view.height - 8 + 0.0001);
  });
  it("never off the left or right edge", () => {
    expect(placeMenu(btn(100, 100), menu, view).left).toBe(8);
    expect(placeMenu(btn(100, 1300), menu, view).left).toBe(1200 - 8 - 230);
  });
});

describe("the menu's wiring (source pins)", () => {
  const src = readFileSync(join(__dirname, "../merge-more-menu.tsx"), "utf8");
  it("portaled into document.body with a fixed position", () => {
    expect(src).toMatch(/createPortal\(/);
    expect(src).toMatch(/document\.body/);
    expect(src).toMatch(/position: "fixed"/);
  });
  it("Esc closes the menu and gives focus back to More ▾; Tab closes without taking focus", () => {
    expect(src).toMatch(/e\.key === "Escape"\) \{ e\.preventDefault\(\); e\.stopPropagation\(\); e\.nativeEvent\.stopImmediatePropagation\(\); setOpen\(false\); btn\.current\?\.focus\(\)/);
    expect(src).toMatch(/e\.key === "Tab"\) \{ setOpen\(false\); return; \}/);
  });
  it("menu roles, and grid keys stay off while it is open", () => {
    expect(src).toMatch(/role="menu"/);
    expect(src).toMatch(/role="menuitem"/);
    expect(src).toMatch(/data-grid-keys-off/);
    expect(src).toMatch(/aria-haspopup="menu"/);
  });
});

describe("the menu is placed again when it changes (review warning on #7246)", () => {
  const src = readFileSync(join(__dirname, "../merge-more-menu.tsx"), "utf8");
  it("a ResizeObserver on the menu and the button re-places it while open, and is disconnected on close", () => {
    expect(src).toContain("new ResizeObserver(() => place())");
    expect(src).toContain("if (menu.current) ro?.observe(menu.current);");
    expect(src).toContain("if (btn.current) ro?.observe(btn.current);");
    expect(src).toContain("ro?.disconnect();");
  });
  it("every render while open places it again (new items), without a state loop", () => {
    expect(src).toContain("useLayoutEffect(() => { if (open) place(); });");
    expect(src).toContain("setPos((cur) => (cur && cur.top === next.top && cur.left === next.left ? cur : next));");
  });
  it("a taller menu after an async read flips above when it no longer fits below", () => {
    const b = btn(440);
    const short = { width: 1200, height: 600 };
    expect(placeMenu(b, { width: 230, height: 120 }, short).top).toBe(464);
    const grown = placeMenu(b, { width: 230, height: 250 }, short);
    expect(grown.top).toBe(440 - 4 - 250);
    expect(grown.top + 250).toBeLessThanOrEqual(600 - 8);
  });
});

