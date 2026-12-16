import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { rowParts } from "@/lib/file-merge-list";
import type { ListRow } from "@/lib/file-merge-list";

// Card #1018 L5 (mockup M3 rev 6): the FM List is a floating box over the schedule, moved by its title
// bar and resized by its corner, its place remembered per browser. The geometry is unit tested in
// src/lib/__tests__/list-box-geometry-1018.test.ts; these pin the box's wiring.
const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");
const panel = src("merge-list-panel.tsx");
const grid = src("schedule-grid.tsx");
const body = (s: string, start: string, end: string) => { const i = s.indexOf(start); expect(i, start).toBeGreaterThan(-1); return s.slice(i, s.indexOf(end, i)); };

describe("the floating box", () => {
  it("floats above the schedule (z-30), keeps its markers, never pushes the grid down", () => {
    expect(panel).toContain("<div data-print-hide data-merge-list data-grid-keys-off");
    const open = body(panel, "<div data-print-hide data-merge-list data-grid-keys-off", ">");
    expect(open).toContain("fixed");
    expect(open).toContain("z-30");
    expect(panel).not.toContain("max-h-72");
  });
  it("is not modal: no backdrop, not counted as a grid modal", () => {
    expect(panel).not.toMatch(/fixed inset-0/);
    const modal = body(grid, "const modalOpen = gridModalOpen({", "});");
    expect(modal).not.toContain("fileListOpen");
  });
  it("the place is read in an effect when it opens, never in a useState initializer", () => {
    expect(panel).not.toMatch(/useState\(\s*\(\)\s*=>[^)]*(schedGet|localStorage)/);
    const eff = body(panel, "useEffect(() => {", "}, []);");
    expect(eff).toContain("schedGet(");
    expect(eff).toContain('addEventListener("resize", onResize)');
    expect(eff).toContain('removeEventListener("resize", onResize)');
  });
  it("the place is written only when a drag ends, in a try (private mode / quota)", () => {
    expect(panel.match(/schedSet\(/g)).toHaveLength(1);
    const end = body(panel, "const endDrag = ", "\n  };");
    expect(end).toContain("try { schedSet(");
  });
  it("a drag ends on pointerup, pointercancel and a lost capture; handles take touch (touch-action: none)", () => {
    for (const h of ["onPointerUp={endDrag}", "onPointerCancel={endDrag}", "onLostPointerCapture={endDrag}"]) {
      expect(panel.split(h).length - 1, h).toBe(2); // title bar and corner grip
    }
    expect(panel.split("touch-none").length - 1).toBe(2);
    expect(panel).toContain("setPointerCapture(");
    expect(panel).not.toMatch(/document\.addEventListener/);
  });
  it("a press on a button in the title bar (✕) never starts a drag; primary button only", () => {
    const start = body(panel, "const startDrag = ", "\n  };");
    expect(start).toContain("e.button !== 0");
    expect(start).toContain('closest("button")');
  });
  it("a plain change shows no reason (the mockup); every other reason is shown after the value", () => {
    expect(panel).toContain("{r.reason && r.reason !== PLAIN_REASON && <span");
  });
  it("Esc inside it still closes it without reaching the grid", () => {
    expect(panel).toContain('if (e.key === "Escape") { e.stopPropagation(); p.onClose(); }');
  });
});

describe("the grid", () => {
  it("passes initials for the rows and full names for their tooltips", () => {
    expect(grid).toContain('initialsOf={(sid) => staffMap.get(sid)?.initials ?? "?"}');
    expect(grid).toContain('nameOf={(sid) => staffMap.get(sid)?.name ?? "?"}');
  });
  it("the two toolbar drop-downs (Request filters, Import/Export) open over the box", () => {
    const menus = grid.match(/<div className="absolute left-0 top-full mt-1 z-(\d+)[^"]*" role="menu"/g) ?? [];
    expect(menus).toHaveLength(2);
    for (const m of menus) expect(m).toContain("z-40");
    // their click-outside layer covers the box too, so a click on it closes the menu first
    expect(grid.match(/<div className="fixed inset-0 z-\[35\]" onClick=\{\(\) => set(RequestMenu|IoMenu)Open\(false\)\} \/>/g)).toHaveLength(2);
  });
});

describe("a row's value: now struck, then the file's", () => {
  const row = (now: string | null, label: string): ListRow => ({
    key: "a:2027-01-20", staffId: "a", date: "2027-01-20", now, warning: false, reason: "",
    choice: { approve: false, reject: false },
    mark: { kind: "change", label } as ListRow["mark"],
  });
  it("now's code or blank; the file's value without its arrow", () => {
    expect(rowParts(row("or", "→ SL"), (id) => id.toUpperCase())).toEqual({ now: "OR", next: "SL" });
    expect(rowParts(row(null, "→ blank"), (id) => id)).toEqual({ now: "blank", next: "blank" });
    expect(rowParts(row("x", "→ 2 files"), (id) => id)).toEqual({ now: "x", next: "2 files" });
  });
});
