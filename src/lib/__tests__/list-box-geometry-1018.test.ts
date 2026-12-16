import { describe, it, expect } from "vitest";
import { BOX_MIN, TITLE_H, clampBox, defaultBox, moveBy, parseStoredBox, resizeBy, type Box } from "../list-box-geometry";

// Card #1018 L5 (mockup M3 rev 6): the FM List is a floating box the user moves and resizes. Its place
// is kept per browser; whatever is stored, the box opens on screen with its title bar reachable.
const vp = { w: 1400, h: 900 };

describe("a stored box is used only when it is whole", () => {
  it("missing, empty, malformed, or not four finite numbers: none (the default place is used)", () => {
    for (const t of [null, undefined, "", "null", "{}", "[]", "not json", '"x"', "42",
      '{"x":1,"y":2,"w":300}', '{"x":"1","y":2,"w":300,"h":200}', '{"x":1,"y":2,"w":300,"h":null}',
      '{"x":1e999,"y":2,"w":300,"h":200}', '{"x":1,"y":2,"w":-300,"h":200}', '{"x":1,"y":2,"w":300,"h":0}']) {
      expect(parseStoredBox(t as string | null), String(t)).toBeNull();
    }
  });
  it("a whole box is read as stored (clamping is separate)", () => {
    expect(parseStoredBox('{"x":-5000,"y":20,"w":420,"h":330}')).toEqual({ x: -5000, y: 20, w: 420, h: 330 });
  });
});

describe("the box stays on screen", () => {
  it("never smaller than the smallest size, never bigger than the window", () => {
    expect(clampBox({ x: 100, y: 100, w: 10, h: 10 }, vp)).toMatchObject({ w: BOX_MIN.w, h: BOX_MIN.h });
    const big = clampBox({ x: 0, y: 0, w: 9999, h: 9999 }, vp)!;
    expect(big.w).toBeLessThanOrEqual(vp.w - 16);
    expect(big.h).toBeLessThanOrEqual(vp.h - 16);
  });
  it("dragged off any side, its title bar stays in view", () => {
    const left = clampBox({ x: -5000, y: 100, w: 400, h: 300 }, vp)!;
    expect(left.x + left.w).toBeGreaterThanOrEqual(80);
    const right = clampBox({ x: 5000, y: 100, w: 400, h: 300 }, vp)!;
    expect(right.x).toBeLessThanOrEqual(vp.w - 80);
    expect(clampBox({ x: 100, y: -300, w: 400, h: 300 }, vp)!.y).toBe(0);
    expect(clampBox({ x: 100, y: 5000, w: 400, h: 300 }, vp)!.y).toBe(vp.h - TITLE_H);
  });
  it("a window smaller than the smallest box: the box fills it, title bar at the top", () => {
    const tiny = { w: 250, h: 120 };
    const b = clampBox({ x: 40, y: 40, w: 400, h: 300 }, tiny)!;
    expect(b.y).toBe(0);
    expect(b.x + b.w).toBeGreaterThanOrEqual(Math.min(80, b.w));
    expect(b.x).toBeLessThanOrEqual(tiny.w - Math.min(80, b.w));
  });
  it("not finite: none; the input is never changed", () => {
    expect(clampBox({ x: NaN, y: 0, w: 300, h: 200 }, vp)).toBeNull();
    expect(clampBox({ x: 0, y: 0, w: 300, h: 200 }, { w: Infinity, h: 900 })).toBeNull();
    const b: Box = { x: -5000, y: -5, w: 10, h: 10 };
    const copy = { ...b };
    clampBox(b, vp);
    expect(b).toEqual(copy);
  });
});

describe("where it opens the first time", () => {
  it("at the right, under the orange bar, 380 wide (the mockup)", () => {
    const b = defaultBox(vp, 120);
    expect(b).toEqual({ x: vp.w - 380 - 28, y: 128, w: 380, h: 360 });
  });
  it("a short window: shorter, but not below the smallest size; still on screen", () => {
    const b = defaultBox({ w: 1000, h: 400 }, 120);
    expect(b.h).toBeGreaterThanOrEqual(BOX_MIN.h);
    expect(b.y).toBeLessThanOrEqual(400 - TITLE_H);
  });
});

describe("dragging", () => {
  const start: Box = { x: 500, y: 200, w: 400, h: 300 };
  it("moves by the pointer's travel from where the drag started, clamped", () => {
    expect(moveBy(start, 30, -20, vp)).toEqual({ x: 530, y: 180, w: 400, h: 300 });
    expect(moveBy(start, 0, -9999, vp).y).toBe(0);
  });
  it("resizes from the corner, clamped to the smallest size and the window", () => {
    expect(resizeBy(start, 50, 40, vp)).toEqual({ x: 500, y: 200, w: 450, h: 340 });
    expect(resizeBy(start, -9999, -9999, vp)).toMatchObject({ w: BOX_MIN.w, h: BOX_MIN.h });
    const huge = resizeBy(start, 9999, 9999, vp);
    expect(huge.x + huge.w).toBeLessThanOrEqual(vp.w);
    expect(huge.y + huge.h).toBeLessThanOrEqual(vp.h);
  });
});
