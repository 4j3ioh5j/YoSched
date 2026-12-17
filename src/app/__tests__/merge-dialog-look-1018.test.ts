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
// Card #1018 L2b: the questions are in the Discrepancies window (mockup M1b rev 4).
const disc = readFileSync(join(__dirname, "../merge-discrepancies-dialog.tsx"), "utf8");
const dbody = (start: string, end: string) => {
  const i = disc.indexOf(start);
  expect(i).toBeGreaterThan(-1);
  const j = disc.indexOf(end, i);
  expect(j).toBeGreaterThan(i);
  return disc.slice(i, j);
};

describe("the box", () => {
  it("title Import a file, no intro sentence, the mockup's width and colors", () => {
    expect(jsx).toContain('<h2 className="text-[18px] font-semibold text-[#e2e8f0]">Import a file</h2>');
    expect(jsx).toContain('role="dialog" aria-label="Import a file"');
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
    // Card #1018 L2b: no questions in the Merge box; the window comes after it.
    expect(jsx.slice(0, at("data-merge-go"))).not.toContain("data-merge-reconcile");
    expect(at("data-merge-go")).toBeLessThan(at("<MergeDiscrepanciesDialog"));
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
    expect(dialog).toContain("useEscape(() => { if (!pairingsOpen && !historyOpen && !timelineAt && !moreOpen && !discOpen) close(); });");
    expect(dialog).toContain("onOpenChange={setMoreOpen}");
    expect(menu).toMatch(/e\.nativeEvent\.stopImmediatePropagation\(\)/);
  });
  it("Saved layouts: the Settings link, and the dialog closes first", () => {
    expect(body("const moreItems: MoreItem[] = [", "\n  ];\n")).toMatch(/\{ key: "layouts", data: "data-merge-layouts", label: "Saved layouts", href: schedHref\("\/settings#file-merge"\), [^\n]*onSelect: close \}/);
  });
  it("the mockup's first items (less the download, card #1030 S2), in its order; the rest only when they apply, after a divider", () => {
    const items = body("const moreItems: MoreItem[] = [", "\n  ];\n");
    const keys = [...items.matchAll(/key: "(\w+)"/g)].map((m) => m[1]);
    // Card #1030 S2: Download the merged file left (Export › In the original file's layout makes the file).
    expect(keys).toEqual(["pairings", "history", "timeline", "layouts", "exports", "details", "layout"]);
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

// Card #1018 L2b: the questions step became the Discrepancies window (mockup M1b rev 4, d0/d1.png).
describe("M1b rev 4: the Merge dialog keeps its parts", () => {
  it("Import file, Months and Export file stay drawn while questions are open (no L2 step)", () => {
    expect(dialog).not.toContain("const asking =");
    expect(dialog).not.toContain("wasAsking");
    for (const t of ["data-merge-import", "<legend className={LBL}>Months to compare</legend>", "data-merge-identity"]) expect(jsx).toContain(t);
  });
});

describe("M1b rev 4: the window", () => {
  it("title Discrepancies and the gray 13px lead, as the mockup's .win h4 and .lead", () => {
    expect(disc).toContain('<h2 id="merge-disc-title" className="px-[22px] pb-1 pt-[18px] text-[18px] font-semibold">Discrepancies</h2>');
    expect(disc).toContain('<p className="px-[22px] pb-1 pt-1.5 text-[13px] text-[#94a3b8]">Reconcile the following discrepancies:</p>');
    expect(disc).toContain('aria-labelledby="merge-disc-title"');
  });
  it("the mockup's .win box: 500px, #111827, #475569 edge, 12px corners, deep shadow", () => {
    expect(dbody("<div ref={boxRef} data-merge-disc", "\n")).toContain('role="dialog" aria-modal="true"');
    expect(disc).toContain("flex max-h-[86vh] w-[500px] max-w-[92vw] flex-col rounded-xl border border-[#475569] bg-[#111827] text-[#e2e8f0] shadow-[0_24px_60px_rgba(0,0,0,.7)]");
  });
  it("the footer: Save (blue, faded while off), Cancel (#334155), N left at the right, a #1e293b rule above", () => {
    const f = dbody("<div data-merge-disc-foot", "\n      </div>\n    </div>");
    expect(f).toContain("border-t border-[#1e293b] px-[22px] pb-[18px] pt-[14px]");
    expect(f).toContain("rounded-lg bg-[#2563eb] px-4 py-[9px] text-[14px] font-semibold text-white");
    expect(f).toContain("disabled:opacity-45");
    expect(f).toContain("rounded-lg bg-[#334155] px-4 py-[9px] text-[14px] font-medium text-[#e2e8f0]");
    expect(f).toContain('<span data-merge-disc-left className="ml-auto text-[12px] text-[#64748b]">{foot.text}</span>');
    expect(f.indexOf("data-merge-disc-save")).toBeLessThan(f.indexOf("data-merge-disc-cancel"));
  });
});

describe("M1b: the questions (unchanged, in the window)", () => {
  const rec = () => dbody("<div data-merge-reconcile", "<div data-merge-disc-foot");
  it("each question is its own .q box: text, bold quoted text, with, then the menu", () => {
    expect(disc).toContain('const Q = "mt-2 flex flex-wrap items-center gap-x-[10px] gap-y-1 rounded-lg border border-[#334155] bg-[#0f172a] px-3 py-[10px] text-[13px] text-[#e2e8f0]";');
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
    const date = dbody("// Date row (card #1018 L2)", "</label>");
    expect(date).not.toContain("Don&apos;t import");
    expect(date).not.toContain("MERGE_SKIP");
  });
  it("date choices are named by dateColumnLabels (review #7262 W2: duplicate headers keep the column number)", () => {
    expect(dbody("// Date row (card #1018 L2)", "</label>")).toContain("dateColumnLabels(h.headers, h.dateCols)");
  });
  it("the Merge dialog's hint line stays (after Cancel it says how many are left, beside Show)", () => {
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
