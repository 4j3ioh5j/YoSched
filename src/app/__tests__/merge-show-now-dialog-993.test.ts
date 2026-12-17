import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #993 P3a: "Show on schedule" in the merge window and the grid's jump to the first change.
// The decisions are unit-tested in src/lib (merge-show-now, file-change-jump); these pin the wiring.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const disc = readFileSync(join(__dirname, "../merge-discrepancies-dialog.tsx"), "utf8");
const body = (src: string, start: string, end: string) => { const i = src.indexOf(start); expect(i).toBeGreaterThan(-1); return src.slice(i, src.indexOf(end, i)); };

describe("the merge window's Show on schedule", () => {
  it("is the main button; More ▾ holds the rest (card #993 P5-3: no Compare here first)", () => {
    const top = body(dialog, "data-merge-show-now", "</button>");
    expect(top).toMatch(/onClick=\{\(\) => void showNow\(\)\}/);
    expect(top).toContain("Show on schedule");
    expect(top).toMatch(/disabled=\{showOff\}/);
    const off = body(dialog, "const showOff =", ";");
    for (const t of ["!file", "!idReady", "!named", "!range.start", "!range.end", "busy", "staging", "saving", "long"]) expect(off).toContain(t);
    expect(dialog).not.toMatch(/\{busy \? "Reading…" : "Compare"\}/);
    // Card #1018 L1: the only Show; it and More ▾ form the mockup's bottom row.
    expect(dialog.match(/void showNow\(\)/g)).toHaveLength(1);
    const go = body(dialog, "data-merge-go", "\n        </div>\n");
    expect(go).toContain("data-merge-show-now");
    expect(go).toContain("<MergeMoreMenu");
    expect(dialog).not.toContain("Compare here first");
  });
  it("compares, then stages only its own reply, and only when nothing must be answered", () => {
    const s = body(dialog, "async function showNow(", "\n  }\n");
    expect(s).toMatch(/const r = await post\(\);/);
    expect(s).toMatch(/if \(!r \|\| !mounted\.current \|\| stageAt !== stageSeq\.current\) return;/);
    // Card #1018 L2b: questions the reply leaves (with the answers it was sent) open the window, no stage.
    expect(s).toMatch(/if \(replyRowsLeft\(r\.kept, r\.sent\) > 0\) \{ setDiscOpen\(true\); return; \}\n\s*const rv = r\.rv;/);
    expect(s.indexOf("replyRowsLeft(")).toBeLessThan(s.indexOf("await stage(rv)"));
    expect(s).toMatch(/if \(!mayStage\(needsAnswer\(rv, \{ codes, names, dateCols \}\), false\)\) return;/);
    expect(s).toMatch(/await stage\(rv\);/);
    // post() hands back its own review, or null when stale, refused or lost.
    const p = body(dialog, "async function post(", "\n  }\n");
    expect(p).toMatch(/Promise<\{ rv: Review; kept: NonNullable<typeof kept>; sent: ReconcileState \} \| null>/);
    expect(p).toMatch(/return \{ rv, kept: nextKept, sent: \{ codes, names, columns, dateCols \} \};/);
  });
  it("review #7074: a name typed while the file is read stops Show (its stage would send the old name)", () => {
    const s = body(dialog, "async function showNow(", "\n  }\n");
    // Captured before the compare, checked after it, before staging.
    const cap = s.indexOf("const stageAt = stageSeq.current;");
    expect(cap).toBeGreaterThan(-1);
    expect(cap).toBeLessThan(s.indexOf("await post()"));
    expect(s).toMatch(/if \(!r \|\| !mounted\.current \|\| stageAt !== stageSeq\.current\) return;/);
    // The name box moves that sequence (and is the only input change that does not call invalidate()).
    expect(body(dialog, "maxLength={80}", "/>")).toMatch(/stageSeq\.current\+\+;/);
  });
  it("a stage reply refreshes the schedule always, but jumps and closes (through close()) only while current", () => {
    const s = body(dialog, "async function stage(", "\n  }\n");
    expect(s).toMatch(/const current = my === stageSeq\.current;/);
    expect(s).toMatch(/afterStage\(/);
    expect(s).toMatch(/if \(o\.refresh\) onStaged\?\.\(\{[^}]*first: o\.first, \.\.\.\(o\.close && notRememberedRef\.current \? \{ notRemembered: notRememberedRef\.current \} : \{\}\), \.\.\.\(o\.close && notImported > 0 \? \{ notImported \} : \{\}\), \.\.\.\(o\.close && keptYosched > 0 \? \{ keptYosched \} : \{\}\), \.\.\.\(o\.close && r\.ok && !agreedRecorded\(b\) \? \{ agreementUnrecorded: true \} : \{\}\) \}\);/);
    expect(s.indexOf("if (!current) return;")).toBeGreaterThan(s.indexOf("onStaged?.("));
    expect(s.indexOf("if (!current) return;")).toBeLessThan(s.indexOf('setChoice({ fileId: id, name, by: "made" })'));
    expect(s).toMatch(/if \(o\.close\) close\(\);/);
    expect(s).not.toMatch(/onClose\(\)/);
  });
  it("review #7064: the stage key survives a compare; input changes and received replies make a new one", () => {
    expect(body(dialog, "async function post(", "\n  }\n")).not.toMatch(/stageKey/);
    expect(body(dialog, "const invalidate = useCallback", "}, [")).toMatch(/stageKeys\.current\.reset\(\);/);
    const s = body(dialog, "async function stage(", "\n  }\n");
    expect(s).toMatch(/form\.set\("stageKey", stageKeys\.current\.take\(\)\)/);
    expect(s).toMatch(/if \(o\.spendKey\) stageKeys\.current\.reset\(\);/);
    // A lost reply keeps the key: the catch never resets it.
    expect(body(s, "} catch {", "} finally")).not.toMatch(/reset\(\)/);
  });
  it("card #993 P3b: Don't import on a row replaces Show on schedule without these", () => {
    expect(dialog).not.toContain("data-merge-show-without");
    expect(dialog).not.toMatch(/showNow\(true\)/);
  });
  it("the date column choice is a row of the reconcile list (card #1018 L2b: in the Discrepancies window)", () => {
    expect(disc.indexOf('data-merge-row="date"')).toBeGreaterThan(disc.indexOf("data-merge-reconcile"));
    expect(dialog).not.toContain('data-merge-row="date"');
  });
  it("card #993 P5-3: no review table, no Apply and no second Show row", () => {
    expect(dialog).not.toMatch(/<table|async function apply\(|stage\(review, "stay"\)/);
  });
});

describe("the grid after Show on schedule", () => {
  it("turns FM on, reads the changes again, and goes to the first change", () => {
    expect(grid).toMatch(/onStaged=\{\(r\) => \{ setFileChangesShown\(true\); setFileRefresh\(\(n\) => n \+ 1\); if \(r\.first\) goToFileChange\(r\.first\); const note = stagedMergeNote\(r\); if \(note\) setMergeNote\(note\); \}\}/);
    const go = body(grid, "function goToFileChange(", "\n  }\n");
    expect(go).toMatch(/planJump\(first, viewKey\)/);
    expect(go).toMatch(/pendingJump\.current = null;/);
    expect(go).toMatch(/pendingJump\.current = \{ \.\.\.first, key: plan\.key \};/);
    expect(go).toMatch(/setViewYear\(plan\.year\);/);
    expect(go).toMatch(/setViewMonth\(plan\.month\);/);
  });
  it("jumps once that month is shown, else drops it; focuses only a shown person", () => {
    const e = body(grid, "const step = jumpStep(", "}, [");
    expect(e).toMatch(/pendingJump\.current, viewKey, liveMode/);
    expect(e).toMatch(/if \(step === "none"\) return;/);
    expect(e).toMatch(/pendingJump\.current = null;/);
    expect(e).toMatch(/if \(step === "jump"\) focusFileChange\(p\);/);
    const f = body(grid, "const focusFileChange = ", "\n  };\n");
    // Review #7074: an earlier selection, its anchor and column focus go first (shortcuts prefer a selection).
    expect(f).toMatch(/^const focusFileChange = \(c: FirstChange\) => \{\n    clearColFocus\(\);/);
    expect(f).not.toMatch(/clearDedFocus\(\)/);
    expect(f).toMatch(/gridStaff\.some\(\(s\) => s\.id === c\.staffId\)/);
    expect(f).toMatch(/jumpToDate\(c\.date\)/);
    // After the month's own scroll to its first day, so the jump wins.
    expect(grid.indexOf("const step = jumpStep(")).toBeGreaterThan(grid.indexOf('tr[data-date="${firstOfMonth}"]'));
  });
});

// Card #1018 L2b (mockup M1b rev 4, approved): the Discrepancies window's wiring. The rules are
// unit-tested in src/lib/__tests__/merge-discrepancies-1018.test.ts.
describe("the Discrepancies window", () => {
  it("only a Show click opens it: before a request while the shown review's rows are unanswered, or from the reply", () => {
    expect(dialog.match(/setDiscOpen\(true\)/g)).toHaveLength(2);
    const s = body(dialog, "async function showNow(", "\n  }\n");
    expect(s.indexOf('=== "open") { setDiscOpen(true); return; }')).toBeLessThan(s.indexOf("await post()"));
    // More ▾'s compare never opens it.
    expect(body(dialog, "const openMore = () => {", "};")).not.toContain("setDiscOpen");
  });
  it("is drawn beside the Merge box, which is inert while it is open", () => {
    expect(dialog).toMatch(/role="dialog" aria-label="Import a file" inert=\{discOpen\}>/);
    const w = body(dialog, "{discOpen && kept && (", "/>");
    expect(w).toContain("<MergeDiscrepanciesDialog kept={kept} answers={rstate}");
    expect(w).toContain("onSave={saveDisc} onCancel={cancelDisc}");
    // After the box's closing tag, inside the Merge overlay.
    const tail = dialog.slice(dialog.indexOf("onUndone={() => (onUndone ? onUndone() : window.location.reload())} />"));
    expect(tail.indexOf("      </div>\n")).toBeLessThan(tail.indexOf("{discOpen && kept && ("));
  });
  it("Escape closes only the window; a click on its dim area reaches neither it nor the Merge overlay", () => {
    expect(dialog).toContain("useEscape(() => { if (!pairingsOpen && !historyOpen && !timelineAt && !moreOpen && !discOpen) close(); });");
    expect(disc).toContain("useEscape(onCancel);");
    const ov = body(disc, "<div data-merge-disc-overlay", "\n");
    expect(ov).toContain("onClick={(e) => e.stopPropagation()}");
    expect(ov).toContain("z-[60]");
  });
  it("edits a draft taken once; Save hands it back (gray while rows are left), Cancel drops it", () => {
    expect(disc).toContain("const [draft, setDraft] = useState<ReconcileState>(() => copy(answers));");
    expect(disc).not.toMatch(/invalidate|setCodes|setNames|setColumns|setDateCols/);
    expect(body(disc, "<button data-merge-disc-save", "</button>")).toMatch(/disabled=\{foot\.saveOff\} onClick=\{\(\) => onSave\(draft\)\}/);
    expect(body(disc, "<button data-merge-disc-cancel", "</button>")).toContain("onClick={onCancel}");
    const save = body(dialog, "const saveDisc = (draft: ReconcileState) => {", "\n  };\n");
    expect(save).toMatch(/if \(answersChanged\(draft, rstate\)\) \{\n\s*invalidate\(\);/);
    for (const k of ["setCodes({ ...draft.codes })", "setNames({ ...draft.names })", "setColumns({ ...draft.columns })", "setDateCols({ ...draft.dateCols })"]) expect(save).toContain(k);
    expect(body(dialog, "const cancelDisc = () =>", ";\n")).not.toMatch(/set(Codes|Names|Columns|DateCols)|invalidate/);
  });
  it("only the list scrolls; the title and the buttons stay put", () => {
    expect(body(disc, "<div ref={boxRef} data-merge-disc", ">")).toContain("flex max-h-[86vh] w-[500px] max-w-[92vw] flex-col");
    expect(body(disc, "<div data-merge-reconcile", ">")).toContain("min-h-0 flex-1 overflow-y-auto");
  });
  it("focus: the first unanswered question on open, Tab wraps inside, Show after close", () => {
    expect(disc).toContain(`querySelector<HTMLSelectElement>('[data-answered="false"] select')`);
    expect(disc).toContain("onKeyDown={trap}");
    expect(body(disc, "const trap = ", "\n  };\n")).toMatch(/last\.focus\(\)[\s\S]*first\.focus\(\)/);
    expect(dialog.match(/requestAnimationFrame\(\(\) => showRef\.current\?\.focus\(\)\)/g)).toHaveLength(2);
  });
  it("a new file closes it", () => {
    expect(body(dialog, "function pickFile(", "\n  }\n")).toContain("setDiscOpen(false); invalidate();");
  });
});
