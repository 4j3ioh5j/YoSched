import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #648 slice 3: Approve / Reject of file changes on the grid, like requests, and what the
// merge window shows of decisions.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
// Card #993 P5-2: the history list moved to its own file, shared by the dialog and the bar.
const history = readFileSync(join(__dirname, "../merge-history.tsx"), "utf8");
const body = (src: string, start: string, end: string) => { const i = src.indexOf(start); expect(i).toBeGreaterThan(-1); return src.slice(i, src.indexOf(end, i)); };

describe("deciding file changes on the grid", () => {
  const fn = body(grid, "const handleFileDecide = useCallback", "const fileDecideRef");
  it("never in Live, without edit rights, or twice at once; one request per upload with its own key", () => {
    expect(fn).toMatch(/if \(fileDeciding\.current \|\| liveModeRef\.current \|\| !canEdit\) return;/);
    expect(fn).toContain("planFileDecisions(fileMarks, cells, action, (sid, d) => assignmentMap.get(`${sid}:${d}`)?.shiftTypeId ?? null)");
    // Slice 4: the loop (one request per batch, its own key, warnings confirmed once and resent
    // with the same key) is shared with the panel and tested in file-change-send-648.
    expect(fn).toMatch(/await sendFileBatches\(plan\.batches, fileSendDeps\(alive\), alive\)/);
    const deps = body(grid, "const fileSendDeps = useCallback(", "}), [confirmGate]);");
    expect(deps).toContain('"/api/schedule/merge/pending/decide"');
    expect(deps).toContain("key: () => crypto.randomUUID()");
    // Card #841: YoSched's own dialog, bound to the operation (approval-bar-grid-841).
    expect(deps).toContain("confirm: (text) => confirmGate.ask(text, alive)");
    expect(fn).toMatch(/finally \{\s*fileDeciding\.current = false;/);
  });
  it("written cells reload the page; otherwise the marks are read again", () => {
    expect(fn).toMatch(/if \(wrote\) \{[\s\S]*window\.location\.reload\(\);/);
    expect(fn).toContain("setFileRefresh((n) => n + 1)");
  });
  it("+ and ! decide file changes INSTEAD of requests while FM is on; never both (review #3841, card #841)", () => {
    const keys = body(grid, 'if (!liveModeRef.current && !picker && canEdit && !activeDedCol && (activeRow || selection.size > 0)', 'if (e.key === "Escape" && !picker)');
    const file = keys.indexOf('if (plusBangTarget(e.key, barModeRef.current) === "file") {');
    expect(file).toBeGreaterThan(-1);
    const req = keys.indexOf("requestApproveRef.current(");
    expect(req).toBeGreaterThan(file);
    expect(keys.slice(file, req)).toMatch(/void fileDecideRef\.current\(e\.key === "\+" \? "approve" : "reject"\);\s*return;\s*\}/);
  });
  it("a reply that arrives after the page is gone does nothing (no reload of the next page; review #3853)", () => {
    const after = fn.slice(fn.indexOf("fileDeciding.current = false;"));
    // Card #993: the reactive busy flag clears beside the ref.
    expect(after).toMatch(/^fileDeciding\.current = false;\s*setFileBusy\(false\);\s*\}\s*(\/\/[^\n]*\n\s*)?if \(!printMountedRef\.current\) return;/);
    expect(after.indexOf("if (!printMountedRef.current) return;")).toBeLessThan(after.indexOf("window.location.reload()"));
  });
  it("a refusal reads the marks again", () => {
    expect(fn).toMatch(/if \(wrote\) \{[\s\S]*\}\s*setFileRefresh\(\(n\) => n \+ 1\);/);
  });
  it("the bar's Approve / Reject decide file changes while FM is on, for editors outside Live (card #841)", () => {
    // Card #993: FM has its own orange bar (shown only in barMode "file"); its buttons decide the bar's cells.
    expect(grid).toContain('{barMode === "file" && fileBar && (');
    expect(grid).toContain('onClick: () => void fileDecideRef.current("approve", fileBar.targets),');
    expect(grid).toContain('onClick: () => void fileDecideRef.current("reject", fileBar.targets),');
  });
});

describe("the merge window", () => {
  it("says how many differences were rejected earlier, and history counts rejected cells", () => {
    expect(dialog).toMatch(/review\.rejectedEarlier\} rejected earlier, not shown/);
    // Card #1017: the row's text comes from runCountsText (rejected included; unit-tested in merge-history-counts-1017).
    expect(history).toMatch(/if \(n\(c\.rejected\)\) parts\.push\(`\$\{n\(c\.rejected\)\} rejected`\)/);
    expect(history).toMatch(/\{runCountsText\(h\.counts\)\}/);
  });
});
