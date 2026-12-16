import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #1018 L1: the Merge dialog matches the approved mockup M1 (_scratch/merge-proposal/template.html).
// These pin the wiring; the texts and the dim-chip rule are unit-tested in
// src/lib/__tests__/merge-dialog-look-1018.test.ts, the menu's placement in merge-more-menu-1018.test.ts.
const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const menu = readFileSync(join(__dirname, "../merge-more-menu.tsx"), "utf8");
const body = (start: string, end: string) => {
  const i = dialog.indexOf(start);
  expect(i).toBeGreaterThan(-1);
  const j = dialog.indexOf(end, i);
  expect(j).toBeGreaterThan(i);
  return dialog.slice(i, j);
};
const jsx = dialog.slice(dialog.indexOf("  return (\n    <div data-print-hide"));

describe("the box", () => {
  it("title Merge with file, no intro sentence, the mockup's width and colors", () => {
    expect(jsx).toContain('<h2 className="text-[18px] font-semibold text-[#e2e8f0]">Merge with file</h2>');
    expect(jsx).toContain('role="dialog" aria-label="Merge with file"');
    expect(jsx).toMatch(/w-\[560px\] max-w-\[95vw\] max-h-\[90vh\] overflow-y-auto rounded-xl border border-\[#334155\] bg-\[#111827\]/);
    expect(dialog).not.toContain("Compare the schedule with an Excel or CSV file");
  });
});

describe("Import file", () => {
  it("the drop box is the file input's label; the input stays focusable (sr-only)", () => {
    const drop = body("<label data-merge-drop", "</label>");
    expect(drop).toMatch(/<input type="file" accept="[^"]*" className="sr-only"/);
    expect(drop).toMatch(/onChange=\{\(e\) => pickFile\(e\.target\.files\?\.\[0\] \?\? null\)\}/);
    expect(drop).toContain("focus-within:ring-2");
    expect(drop).toContain("Drag or select");
  });
  it("a drop takes the first file, only an xlsx or csv, through the same pickFile", () => {
    const drop = body("<label data-merge-drop", "</label>");
    expect(drop).toMatch(/onDragOver=\{\(e\) => \{ e\.preventDefault\(\); setDragOver\(true\); \}\}/);
    expect(drop).toMatch(/const f = e\.dataTransfer\.files\?\.\[0\];/);
    expect(drop).toContain('if (!/\\.(xlsx|csv)$/i.test(f.name)) { setError("Drop an Excel (.xlsx) or CSV file."); return; }');
    expect(drop).toMatch(/setError\(null\); pickFile\(f\);/);
  });
  it("the gray line comes from the file-months reply, bound to its file", () => {
    const fm = body("async function readFileMonths(", "\n  }\n");
    expect(fm).toMatch(/setFmNote\(null\);\s*setFileMeta\(null\);\s*if \(!f\) return;/);
    expect(fm.indexOf("setFileMeta({ sheets: b?.sheets, dates, people: b?.people });")).toBeGreaterThan(fm.indexOf("if (my !== fmSeq.current || !mounted.current) return;"));
    expect(body("<label data-merge-drop", "</label>")).toContain('{file ? importMeta(fileMeta ?? {}) : "Excel (.xlsx) or CSV"}');
  });
});

describe("Months to compare", () => {
  it("the switch keeps real radios (sr-only), one name", () => {
    expect(jsx).toMatch(/<input type="radio" name="merge-months-mode" value=\{m\} checked=\{mode === m\} className="sr-only" onChange=\{\(\) => choose\(\(\) => setMode\(m\)\)\} \/>/);
  });
  it("dimmed chips by chipDim, still clickable", () => {
    const chips = body("const chips = chipMonths(", "})()}");
    expect(chips).toMatch(/const dim = chipDim\(i, chips\.length, on, inFile\);/);
    expect(chips).toMatch(/onClick=\{\(\) => choose\(\(\) => setSpan\(clickChip\(span, m\)\)\)\}/);
  });
});

describe("Export file and the bottom row", () => {
  it("order: Import file, months, Export file, then the bottom row", () => {
    const at = (t: string) => { const i = jsx.indexOf(t); expect(i).toBeGreaterThan(-1); return i; };
    expect(at("data-merge-import")).toBeLessThan(at("<legend"));
    expect(at("<legend")).toBeLessThan(at("data-merge-identity"));
    expect(at("data-merge-identity")).toBeLessThan(at("data-merge-go"));
    expect(at("data-merge-reconcile")).toBeLessThan(at("data-merge-go"));
  });
  it("one Show, in the bottom row with More ▾", () => {
    expect(dialog.match(/void showNow\(\)/g)).toHaveLength(1);
    expect(dialog.match(/data-merge-show-now/g)).toHaveLength(1);
    expect(body("data-merge-asks", "</p>")).not.toContain("<button");
  });
});

describe("More ▾", () => {
  it("the menu is portaled with a fixed position (never clipped by the dialog's scroll box)", () => {
    expect(dialog).not.toMatch(/<details[^>]*data-merge-more/);
    expect(menu).toMatch(/createPortal\(/);
    expect(menu).toMatch(/position: "fixed"/);
  });
  it("Escape while the menu is open closes only the menu", () => {
    expect(dialog).toContain("useEscape(() => { if (!pairingsOpen && !historyOpen && !moreOpen) close(); });");
    expect(dialog).toContain("onOpenChange={setMoreOpen}");
    expect(menu).toMatch(/e\.nativeEvent\.stopImmediatePropagation\(\)/);
  });
  it("Saved layouts: the Settings link, and the dialog closes first", () => {
    expect(body("const moreItems: MoreItem[] = [", "\n  ];\n")).toMatch(/\{ key: "layouts", data: "data-merge-layouts", label: "Saved layouts", href: schedHref\("\/settings#file-merge"\), [^\n]*onSelect: close \}/);
  });
  it("the mockup's four first, in its order; the rest only when they apply, after a divider", () => {
    const items = body("const moreItems: MoreItem[] = [", "\n  ];\n");
    const keys = [...items.matchAll(/key: "(\w+)"/g)].map((m) => m[1]);
    expect(keys).toEqual(["pairings", "download", "history", "layouts", "exports", "details", "layout"]);
    for (const k of ["exports", "details", "layout"]) expect(items).toMatch(new RegExp(`\\.\\.\\.\\([^\\n]*\\? \\[\\{ key: "${k}"[^\\n]*extra: true`));
    expect(menu).toMatch(/\{extra\.length > 0 && <div role="separator"/);
  });
  it("Pairings · N shows from the first open: opening More ▾ reads the count; a late answer never wins", () => {
    const read = body("const readPairingsCount = async () => {", "\n  };\n");
    expect(read).toContain("const my = ++pcSeq.current;");
    expect(read).toContain('await fetch("/api/settings/file-merge/pairing")');
    expect(read).toMatch(/if \(my !== pcSeq\.current \|\| !mounted\.current\) return;/);
    expect(read).toContain("pairingsCountOf(r.ok, b)");
    expect(body("const openMore = () => {", "\n  };\n")).toContain("void readPairingsCount();");
    // The Pairings window's own count bumps the sequence, so an older menu read can't overwrite it.
    expect(dialog).toContain("const pairingsLoaded = (n: number) => { pcSeq.current++; setPairingsCount(n); };");
    expect(jsx).toContain("onLoaded={pairingsLoaded}");
  });
});
