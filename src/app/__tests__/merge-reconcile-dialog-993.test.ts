import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #993 P3b (mockup M1b): one "Reconcile the following discrepancies" list in "Merge with a file".
// The decisions are unit-tested in src/lib (merge-reconcile, merge-skip); these pin the wiring.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
// Card #1018 L2b: the rows moved into the Discrepancies window, unchanged; they edit its draft.
const disc = readFileSync(join(__dirname, "../merge-discrepancies-dialog.tsx"), "utf8");
const lib = readFileSync(join(__dirname, "../../lib/merge-reconcile.ts"), "utf8");
const body = (src: string, start: string, end: string) => { const i = src.indexOf(start); expect(i).toBeGreaterThan(-1); return src.slice(i, src.indexOf(end, i)); };
const block = () => body(disc, "data-merge-reconcile", "data-merge-disc-foot");

describe("the reconcile list", () => {
  it("one block, one row per question, no Remember checkbox and no per-block Compare buttons", () => {
    const b = block();
    expect(disc).toContain("Reconcile the following discrepancies:");
    expect(b).not.toContain('type="checkbox"');
    for (const gone of ["Compare with these columns", "Compare with these codes", "Compare with these names", ">Compare again</button>", "Leave unread", "Leave unmatched", "Ignore this column"]) {
      expect(dialog).not.toContain(gone);
    }
    expect(dialog).not.toMatch(/setRemember(Code|Name)?\(/);
    // Card #1018 L2: the mockup's form, "Pair shift "CALL*" with [menu]" (look pinned in merge-dialog-look-1018).
    expect(b).toMatch(/<span>Pair \{isShift \? "shift" : "staff"\}<\/span>\s*<b [^\n]*?>&quot;\{row\.text\}&quot;<\/b>\s*<span>with<\/span>/);
    expect(b).toMatch(/<span>Pair column<\/span>\s*<b [^\n]*?>&quot;\{row\.text\}&quot;<\/b>\s*<span>with<\/span>/);
    expect(b).toMatch(/<span>Pair<\/span><b>Date<\/b>/);
  });
  it("Choose… first; Don't import last on shifts, staff and columns (MERGE_SKIP / ignore), never on the date", () => {
    const b = block();
    // Card #1018 L2: the options are data for PairSelect, in the same order.
    expect(b.match(/\{ value: "", label: "Choose…" \}/g)).toHaveLength(2);
    expect(b).toContain('{ value: none, label: "Choose…" }');
    expect(b).toContain('const none = JSON.stringify("");');
    expect(b).toMatch(/\{ value: MERGE_SKIP, label: "Don't import" \},\n\s*\];/);
    expect(b).toMatch(/\{ value: JSON\.stringify\(\{ kind: "ignore" \}\), label: "Don't import" \},\n\s*\];/);
    const date = body(b, "// Date row (card #1018 L2)", "</label>");
    expect(date).not.toContain("Don't import");
    expect(date).not.toContain("MERGE_SKIP");
  });
  it("rows come from the kept review; Show opens the window while a row is unanswered (L2b)", () => {
    expect(dialog).toMatch(/const askRows = kept \? reconcileRows\(reconcileQ\(kept\), rstate\) : \[\];/);
    expect(dialog).toMatch(/const left = rowsLeft\(askRows\);/);
    // Card #1018 L2b: Show stays on and opens the Discrepancies window instead.
    expect(body(dialog, "const showOff =", ";")).not.toContain("left > 0");
    expect(body(dialog, "async function showNow(", "\n  }\n")).toContain('if (showAction({ left, reviewCurrent: review !== null }) === "open") { setDiscOpen(true); return; }');
    expect(disc).toContain("const rows = reconcileRows(reconcileQ(kept), draft);");
    // P3c (#1011): the line says a clash first, else how many are left.
    expect(body(dialog, "data-merge-asks", "</div>")).toMatch(/left > 0 \? footerText\(askRows\)/);
  });
  it("a chosen column stays listed after the compare (the server matches it)", () => {
    const p = body(dialog, "async function post(", "\n  }\n");
    expect(p).toMatch(/const stillChosenCols = \(kept\?\.unmatched \?\? \[\]\)\.filter\(\(u\) => columns\[u\.header\] !== undefined && !rv\.unmatched\.some/);
    expect(p).toMatch(/const unmatched = \[\.\.\.rv\.unmatched, \.\.\.stillChosenCols\];/);
    expect(p).toMatch(/const nextKept = \{ unmatched, [^\n]*\n\s*setKept\(nextKept\);/);
  });
  it("without permission to edit Settings: one gray line, nothing remembered", () => {
    expect(block()).toContain("Your pairings apply to this import only: remembering them needs permission to edit Settings.");
    expect(body(dialog, "async function post(", "\n  }\n")).toMatch(/mayRemember: !!kept\.mayRemember/);
  });
});

describe("remembering", () => {
  it("one PUT to the pairing route per pairing, before the compare; the old list saves are gone", () => {
    const p = body(dialog, "async function post(", "\n  }\n");
    expect(p).toMatch(/pairingsToRemember\(reconcileQ\(kept\), \{ codes, names, columns, dateCols \}/);
    expect(p).toMatch(/for \(const p of toRemember\) \{\n\s*const s = await fetch\("\/api\/settings\/file-merge\/pairing", \{ method: "PUT"[^\n]*body: JSON\.stringify\(p\), signal: ac\.signal \}\);/);
    expect(p.indexOf("/api/settings/file-merge/pairing")).toBeLessThan(p.indexOf("/api/schedule/merge/review"));
    expect(p).not.toContain("/api/settings/file-merge/aliases");
    expect(p).not.toContain("/api/settings/file-merge/code-aliases");
  });
  it("a refused one (an older server: 404) is said, and the compare still runs", () => {
    const p = body(dialog, "async function post(", "\n  }\n");
    expect(p).toMatch(/s\.status === 404 \? "this YoSched cannot remember pairings yet"/);
    expect(p).toMatch(/const note = refused\.length \? `Not remembered: \$\{refused\.join\("; "\)\}` : null;/);
    expect(p).toMatch(/notRememberedRef\.current = note;[^\n]*\n\s*setRememberNote\(note\);/);
    // No return between the saves and the compare except the stale check.
    const between = p.slice(p.indexOf("for (const p of toRemember)"), p.indexOf("/api/schedule/merge/review"));
    expect(between.match(/return/g)).toHaveLength(1);
    expect(between).toMatch(/if \(my !== seq\.current \|\| !mounted\.current\) return null;/);
  });
  it("review #7102: the note reaches the schedule's bar when Show closes the dialog, and stays until dismissed", () => {
    const st = body(dialog, "async function stage(", "\n  }\n");
    expect(st).toMatch(/\.\.\.\(o\.close && notRememberedRef\.current \? \{ notRemembered: notRememberedRef\.current \} : \{\}\)/);
    expect(grid).toMatch(/const note = stagedMergeNote\(r\); if \(note\) setMergeNote\(note\);/);
    const bar = body(grid, "{mergeNote && (", "</span>");
    expect(bar).toContain("data-merge-note");
    expect(bar).toMatch(/aria-label="Dismiss" title="Dismiss" onClick=\{\(\) => setMergeNote\(null\)\}/);
    // A new file starts without the earlier note.
    expect(dialog).toMatch(/setRememberNote\(null\); notRememberedRef\.current = null;/);
  });
});

describe("the compare and stage forms are unchanged (an old server reads them as before)", () => {
  it("the same keys, sent only when set", () => {
    for (const fn of ["async function post(", "async function stage("]) {
      const f = body(dialog, fn, "\n  }\n");
      for (const k of ["columns", "dateCols", "codes", "names"]) {
        expect(f).toContain(`if (Object.keys(${k}).length) form.set("${k}", JSON.stringify(${k}));`);
      }
    }
  });
});

describe("P3c: Don't import remembered, cells not imported, two columns on one target", () => {
  it("the remembered Don't import texts ride the kept review into the pairings sent (expect \"!skip\")", () => {
    const p = body(dialog, "async function post(", "\n  }\n");
    // Card #1021: and whether the server keeps the file's column answers itself.
    expect(p).toMatch(/skipTexts: kept\.skipTexts, remembersColumns: kept\.remembersColumns,\n\s*\}\) : \[\];/);
    expect(p).toMatch(/const nextKept = \{ unmatched, [^\n]*skipTexts: rv\.skipTexts,/);
  });
  it("#1011 W2: the server's duplicate verdict is keyed on the columns this compare was sent, from its own rows only", () => {
    const p = body(dialog, "async function post(", "\n  }\n");
    // Review #7123: verdicts come from this compare's own rows (rv.unmatched), never kept ones.
    // Card #1021: the kept review also carries remembersColumns and the date columns resolved from the file's memory.
    expect(p).toMatch(/dupAt: duplicateVerdicts\(rv\.unmatched, unmatched, columns\), remembersColumns: rv\.remembersColumns, resolvedDateCols: rv\.resolvedDateCols \};/);
    expect(lib).toMatch(/dateSheets: k\.headers\.filter\(\(h\) => h\.dateCols\.length > 1 && !resolved\(h\.sheet\)\), dupAt: k\.dupAt \};/);
  });
  it("#1011: a clashing column row says so in amber instead of its note", () => {
    const row = body(block(), 'data-merge-row="column"', "</label>");
    expect(row).toContain("{row.conflict ? <span data-merge-conflict className=\"basis-full text-[12px] text-[#fbbf24]\">{conflictText(row.conflict)}</span> : note}");
  });
  it("W4: the cells not imported reach the schedule when Show closes the dialog (card #993 P5-3: Show always closes)", () => {
    const st = body(dialog, "async function stage(", "\n  }\n");
    expect(st).toMatch(/notImported = Number\(b\?\.notImported \?\? 0\) \|\| 0,/);
    expect(st).toMatch(/\.\.\.\(o\.close && notImported > 0 \? \{ notImported \} : \{\}\)/);
    // The schedule keeps one note for both (dismissed by its ×).
    expect(grid).toMatch(/const note = stagedMergeNote\(r\); if \(note\) setMergeNote\(note\);/);
    expect(grid).not.toMatch(/if \(r\.notRemembered\) setMergeNote\(r\.notRemembered\);/);
  });
  it("the FM bar adds the open imports' cells not imported, in gray, only on a good read", () => {
    expect(grid).toMatch(/const fileNotImported = pendingNotImported\(pendingView\?\.imports \?\? \[\]\);/);
    const bar = body(grid, "{pendingReadState === \"ok\" && fileNotImported > 0 && (", ")}");
    expect(bar).toContain("data-not-imported");
    expect(bar).toContain("text-slate-400");
    expect(bar).toMatch(/· \{fileNotImported === 1 \? "1 cell" : `\$\{fileNotImported\} cells`\} not imported/);
  });
});
