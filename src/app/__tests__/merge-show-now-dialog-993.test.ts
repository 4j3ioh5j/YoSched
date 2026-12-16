import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #993 P3a: "Show on schedule" in the merge window and the grid's jump to the first change.
// The decisions are unit-tested in src/lib (merge-show-now, file-change-jump); these pin the wiring.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const body = (src: string, start: string, end: string) => { const i = src.indexOf(start); expect(i).toBeGreaterThan(-1); return src.slice(i, src.indexOf(end, i)); };

describe("the merge window's Show on schedule", () => {
  it("is the main button; Compare moves under More as Compare here first", () => {
    const top = body(dialog, "data-merge-show-now", "</button>");
    expect(top).toMatch(/onClick=\{\(\) => void showNow\(\)\}/);
    expect(top).toContain("Show on schedule");
    expect(top).toMatch(/disabled=\{showOff\}/);
    const off = body(dialog, "const showOff =", ";");
    for (const t of ["!file", "!idReady", "!named", "!range.start", "!range.end", "busy", "staging", "applying", "long"]) expect(off).toContain(t);
    expect(dialog).not.toMatch(/\{busy \? "Reading…" : "Compare"\}/);
    const more = body(dialog, "<summary", "</details>");
    expect(more).toContain("More ▾");
    expect(more).toMatch(/setDetail\(true\); void post\(false\);/);
    expect(more).toContain("Compare here first");
  });
  it("compares, then stages only its own reply, and only when nothing must be answered", () => {
    const s = body(dialog, "async function showNow(", "\n  }\n");
    expect(s).toMatch(/const rv = leave && review \? review : await post\(false\);/);
    expect(s).toMatch(/if \(!rv \|\| !mounted\.current \|\| stageAt !== stageSeq\.current\) return;/);
    expect(s).toMatch(/if \(!mayStage\(needsAnswer\(rv, \{ codes, names, dateCols \}\), leave\)\) return;/);
    expect(s).toMatch(/await stage\(rv, "close"\);/);
    // post() hands back its own review, or null when stale, refused or lost.
    const p = body(dialog, "async function post(", "\n  }\n");
    expect(p).toMatch(/Promise<Review \| null>/);
    expect(p).toMatch(/return rv;/);
  });
  it("review #7074: a name typed while the file is read stops Show (its stage would send the old name)", () => {
    const s = body(dialog, "async function showNow(", "\n  }\n");
    // Captured before the compare, checked after it, before staging.
    const cap = s.indexOf("const stageAt = stageSeq.current;");
    expect(cap).toBeGreaterThan(-1);
    expect(cap).toBeLessThan(s.indexOf("await post(false)"));
    expect(s).toMatch(/if \(!rv \|\| !mounted\.current \|\| stageAt !== stageSeq\.current\) return;/);
    // The name box moves that sequence (and is the only input change that does not call invalidate()).
    expect(body(dialog, "maxLength={80}", "/>")).toMatch(/stageSeq\.current\+\+;/);
  });
  it("a stage reply refreshes the schedule always, but jumps and closes (through close()) only while current", () => {
    const s = body(dialog, "async function stage(", "\n  }\n");
    expect(s).toMatch(/const current = my === stageSeq\.current;/);
    expect(s).toMatch(/afterStage\(/);
    expect(s).toMatch(/if \(o\.refresh\) onStaged\?\.\(\{[^}]*first: o\.first \}\);/);
    expect(s.indexOf("if (!current) return;")).toBeGreaterThan(s.indexOf("onStaged?.("));
    expect(s.indexOf("if (!current) return;")).toBeLessThan(s.indexOf('setChoice({ fileId: id, name, by: "made" })'));
    expect(s).toMatch(/if \(o\.close\) \{ close\(\); return; \}/);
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
  it("review #7064: an unread column, code or name may be left out on purpose", () => {
    const leave = body(dialog, "data-merge-show-without", "</button>");
    expect(leave).toMatch(/onClick=\{\(\) => void showNow\(true\)\}/);
    expect(leave).toContain("Show on schedule without these");
    const row = dialog.slice(dialog.indexOf("data-merge-asks"), dialog.indexOf("data-merge-show-without"));
    expect(row).toMatch(/!mustAnswer\(need\) && mayLeave\(need\) > 0/);
  });
  it("the date column choice is asked outside the review table and survives a choice", () => {
    expect(dialog).toMatch(/const twoDateSheets = \(review \?\? kept\)\?\.headers\.filter\(\(h\) => h\.dateCols\.length > 1\) \?\? \[\];/);
    expect(dialog.indexOf("twoDateSheets.map(")).toBeLessThan(dialog.indexOf("{review && detail && ("));
  });
  it("the review table, Apply and the old Show row only under Compare here first; that row stays open", () => {
    expect(dialog).toContain("{review && detail && (");
    expect(dialog).toMatch(/onClick=\{\(\) => void stage\(review, "stay"\)\}/);
  });
});

describe("the grid after Show on schedule", () => {
  it("turns FM on, reads the changes again, and goes to the first change", () => {
    expect(grid).toMatch(/onStaged=\{\(r\) => \{ setFileChangesShown\(true\); setFileRefresh\(\(n\) => n \+ 1\); if \(r\.first\) goToFileChange\(r\.first\); \}\}/);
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
