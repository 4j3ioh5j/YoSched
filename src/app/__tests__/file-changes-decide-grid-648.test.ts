import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #648 slice 3: Approve / Reject of file changes on the grid, like requests, and what the
// merge window shows of decisions.
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const body = (src: string, start: string, end: string) => { const i = src.indexOf(start); expect(i).toBeGreaterThan(-1); return src.slice(i, src.indexOf(end, i)); };

describe("deciding file changes on the grid", () => {
  const fn = body(grid, "const handleFileDecide = useCallback", "const fileDecideRef");
  it("never in Live, without edit rights, or twice at once; one request per upload with its own key", () => {
    expect(fn).toMatch(/if \(fileDeciding\.current \|\| liveModeRef\.current \|\| !canEdit\) return;/);
    expect(fn).toContain("planFileDecisions(fileMarks, cells, action, (sid, d) => assignmentMap.get(`${sid}:${d}`)?.shiftTypeId ?? null)");
    // Slice 4: the loop (one request per batch, its own key, warnings confirmed once and resent
    // with the same key) is shared with the panel and tested in file-change-send-648.
    expect(fn).toMatch(/await sendFileBatches\(plan\.batches, fileSendDeps, /);
    const deps = body(grid, "const fileSendDeps = useMemo<SendDeps>(", "}), []);");
    expect(deps).toContain('"/api/schedule/merge/pending/decide"');
    expect(deps).toContain("key: () => crypto.randomUUID()");
    expect(deps).toContain("confirm: (text) => window.confirm(text)");
    expect(fn).toMatch(/finally \{\s*fileDeciding\.current = false;/);
  });
  it("written cells reload the page; otherwise the marks are read again", () => {
    expect(fn).toMatch(/if \(wrote\) \{[\s\S]*window\.location\.reload\(\);/);
    expect(fn).toContain("setFileRefresh((n) => n + 1)");
  });
  it("+ and ! decide file changes INSTEAD of requests when FL is on and a target cell has one; never both (review #3841)", () => {
    const keys = body(grid, 'if (!liveModeRef.current && !picker && canEdit && !activeDedCol && (activeRow || selection.size > 0)', 'if (e.key === "Escape" && !picker)');
    const file = keys.indexOf('if (e.key !== "^" && fileKeysTarget(showFileChangesRef.current, fileMarksRef.current, keyCells)) {');
    expect(file).toBeGreaterThan(-1);
    const req = keys.indexOf("requestApproveRef.current(");
    expect(req).toBeGreaterThan(file);
    expect(keys.slice(file, req)).toMatch(/void fileDecideRef\.current\(e\.key === "\+" \? "approve" : "reject"\);\s*return;\s*\}/);
    expect(keys).toContain("const keyCells = targetCells(selection, activeCol, activeRow);");
    expect(grid).toMatch(/useEffect\(\(\) => \{ fileMarksRef\.current = fileMarks; \}, \[fileMarks\]\);/);
  });
  it("a reply that arrives after the page is gone does nothing (no reload of the next page; review #3853)", () => {
    const after = fn.slice(fn.indexOf("fileDeciding.current = false;"));
    expect(after).toMatch(/^fileDeciding\.current = false;\s*\}\s*(\/\/[^\n]*\n\s*)?if \(!printMountedRef\.current\) return;/);
    expect(after.indexOf("if (!printMountedRef.current) return;")).toBeLessThan(after.indexOf("window.location.reload()"));
  });
  it("a refusal reads the marks again", () => {
    expect(fn).toMatch(/if \(wrote\) \{[\s\S]*\}\s*setFileRefresh\(\(n\) => n \+ 1\);/);
  });
  it("the Approve file / Reject file buttons show only with FL on, outside Live, for editors", () => {
    const i = grid.indexOf(">\n              Approve file");
    expect(i).toBeGreaterThan(-1);
    expect(grid.slice(grid.lastIndexOf("{canEdit && showFileChanges && !liveMode && (", i), i)).toContain('fileDecideRef.current("approve")');
    expect(grid).toMatch(/fileDecideRef\.current\("reject"\)[\s\S]{0,400}Reject file/);
  });
});

describe("the merge window", () => {
  it("says how many differences were rejected earlier, and history counts rejected cells", () => {
    expect(dialog).toMatch(/review\.rejectedEarlier\} rejected earlier, not shown/);
    expect(dialog).toMatch(/h\.counts\.rejected \? `, \$\{h\.counts\.rejected\} rejected`/);
  });
});
