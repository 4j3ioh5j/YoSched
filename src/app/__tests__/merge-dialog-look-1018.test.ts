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

// Card #1018 L2: the questions step (mockup M1b, template.html 238-247; m1.png).
describe("M1b: one short step", () => {
  it("while questions are asked, Import file, Months and Export file are not drawn", () => {
    expect(dialog).toContain("const asking = !!kept && askRows.length > 0;");
    const hidden = body("{!asking && (", "{/* Notes, panels and the reconcile rows");
    expect(hidden).toContain("data-merge-import");
    expect(hidden).toContain("<legend className={LBL}>Months to compare</legend>");
    expect(hidden).toContain("data-merge-identity");
    // The bottom row, the notes and the questions stay.
    const after = body("{/* Notes, panels and the reconcile rows", "{pairingsOpen && (");
    expect(after).toContain("data-merge-reconcile");
    expect(after).toContain("data-merge-show-now");
    expect(after).toContain("<MergeMoreMenu");
  });
  it("focus moves to the first unanswered question when the step appears (review #7260)", () => {
    const fx = body("// Card #1018 L2: focus the first unanswered question", "}, [asking, moreOpen]);");
    expect(fx).toContain("asking && !wasAsking.current && !moreOpen");
    // Review #7262 W1: a review the open More ▾ started may reveal the questions: the menu keeps focus.
    expect(dialog).toContain("}, [asking, moreOpen]);");
    expect(fx).toContain('[data-answered="false"] select');
    expect(fx).toContain("wasAsking.current = asking;");
  });
});

describe("M1b: the questions", () => {
  const rec = () => body("<div data-merge-reconcile", "{kept && askRows.length === 0 && rememberNote");
  it("the lead line is gray 13px, as the mockup's .lead", () => {
    expect(rec()).toContain('<p className="mb-4 mt-[10px] text-[13px] text-[#94a3b8]">Reconcile the following discrepancies:</p>');
    expect(rec()).not.toContain("text-amber-300\">Reconcile");
  });
  it("each question is its own .q box: text, bold quoted text, with, then the menu", () => {
    expect(dialog).toContain('const Q = "mt-2 flex flex-wrap items-center gap-x-[10px] gap-y-1 rounded-lg border border-[#334155] bg-[#0f172a] px-3 py-[10px] text-[13px] text-[#e2e8f0]";');
    const r = rec();
    expect(r.match(/className=\{Q\}/g)?.length).toBe(3);
    expect(r).toContain('<span>Pair {isShift ? "shift" : "staff"}</span>');
    expect(r).toContain("<span>Pair column</span>");
    expect(r).toContain("<span>Pair</span><b>Date</b>");
    expect(r.match(/<span>with<\/span>/g)?.length).toBe(3);
  });
  it("no inline counts or sheet names: they are in the bold text's title", () => {
    const r = rec();
    expect(r).not.toMatch(/\(\{u\.cells\.length\}/);
    expect(r).not.toContain("`${row.sheets.length} sheets`})</span>");
    expect(r).toContain("title={cellsTitle(");
  });
  it("notes that apply sit inside the row's box on their own line", () => {
    const r = rec();
    expect(r).toContain('<span className="basis-full text-[12px] text-[#64748b]">{NOT_KEPT_TEXT[why]}</span>');
    expect(r).toContain('<span data-merge-conflict className="basis-full text-[12px] text-[#fbbf24]">{conflictText(row.conflict)}</span>');
  });
  it("every question's menu is a PairSelect; the date row has no Don't import", () => {
    const r = rec();
    expect(r.match(/<PairSelect /g)?.length).toBe(3);
    expect(r).not.toMatch(/<select /);
    const date = body("// Date row (card #1018 L2)", "</label>");
    expect(date).not.toContain("Don&apos;t import");
    expect(date).not.toContain("MERGE_SKIP");
  });
  it("date choices are named by dateColumnLabels (review #7262 W2: duplicate headers keep the column number)", () => {
    const date = body("// Date row (card #1018 L2)", "</label>");
    expect(date).toContain("dateColumnLabels(h.headers, h.dateCols)");
  });
  it("the footer line shows only while a question is unanswered (the mockup's answered state has none)", () => {
    expect(dialog).toContain("{file && (left > 0 || (need !== null && mustAnswer(need))) && (");
    expect(dialog).not.toContain("{file && (askRows.length > 0 ||");
  });
});

describe("PairSelect (moved to pair-select.tsx in card #1018 L3a)", () => {
  const shared = readFileSync(join(__dirname, "../pair-select.tsx"), "utf8");
  const ps = () => { const i = shared.indexOf("export function PairSelect("); expect(i).toBeGreaterThan(-1); return shared.slice(i, shared.indexOf("\n}\n", i)); };
  it("the drawn .sel box, the native select laid over it (opacity-0), the drawn text aria-hidden (review #7260)", () => {
    const p = ps();
    expect(p).toContain("minWidth = 150");
    expect(p).toContain("relative ml-auto inline-flex items-center rounded-md border border-[#475569] bg-[#1e293b] px-2 py-1 text-[#e2e8f0] focus-within:ring-2 focus-within:ring-blue-500");
    expect(p).toContain('<span aria-hidden="true"');
    expect(p).toContain("absolute inset-0 h-full w-full cursor-pointer opacity-0");
    expect(p).toContain("pairSelectText(options, value, none)");
    expect(p).toContain('{text ?? "Choose"} ▾');
  });
});
