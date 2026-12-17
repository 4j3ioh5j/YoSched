import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #993 P5-2: List and More ▾ on the orange FM bar. The rows and their rules are unit tested in
// src/lib/__tests__/file-merge-list-993.test.ts; these pin the grid's and the dialog's wiring.
const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");
const grid = src("schedule-grid.tsx");
const dialog = src("merge-file-dialog.tsx");
const menu = src("fm-more-menu.tsx");
const panel = src("merge-list-panel.tsx");
const body = (s: string, start: string, end: string) => { const i = s.indexOf(start); expect(i, start).toBeGreaterThan(-1); return s.slice(i, s.indexOf(end, i)); };

describe("the List panel", () => {
  it("closes with the bar's mode and on another month; its rows are listRows of the shown columns", () => {
    expect(grid).toContain("useEffect(() => { setFileListOpen(false); }, [barMode, viewKey]);");
    const rows = body(grid, "const fileListRows = useMemo(", "]);");
    expect(rows).toContain('barMode === "file" && fileListOpen ? listRows({');
    expect(rows).toContain("shownStaffIds: gridStaff.map((p) => p.id)");
    expect(grid).toContain('{barMode === "file" && fileBar && fileListOpen && (');
  });
  it("✓ / ✕ use the bar's own decision for one cell, or open the choice when it needs one", () => {
    expect(grid).toContain('onAct={(row, action) => { if (rowAction(row, action) === "choose") openFilePanel(row.key); else void fileDecideRef.current(action, [{ staffId: row.staffId, date: row.date }]); }}');
    expect(grid).toContain("onGo={(row) => focusFileChange({ staffId: row.staffId, date: row.date })}");
    expect(grid).toContain("busy={fileBusy}");
  });
  it("Esc inside it closes it without reaching the grid; the 500 cap is said", () => {
    expect(panel).toContain('if (e.key === "Escape") { e.stopPropagation(); p.onClose(); }');
    expect(panel).toContain("shown.slice(0, LIST_MAX)");
    expect(panel).toContain("Listing the first {LIST_MAX} of {shown.length}.");
  });
});

describe("More ▾", () => {
  it("Pairings moved from the note line into the menu; history is a grid modal", () => {
    const bar = body(grid, "{/* Card #993: the orange FM bar", "onDone={turnFileChangesOff}");
    expect(bar).not.toContain("data-fm-pairings");
    expect(menu.match(/data-fm-pairings/g)).toHaveLength(1);
    expect(grid).toContain("showPairings, showMergeHistory, showFmMore: fmMoreOpen, showConnector });");
    expect(grid).toContain("onHistory={() => setShowMergeHistory(true)}");
  });
  it("closes on a click outside and on Esc", () => {
    expect(menu).toContain('document.addEventListener("mousedown", down);');
    expect(menu).toContain('if (e.key === "Escape") setOpen(false);');
  });
  it("Download is disabled without a Show's form, and says how to get one", () => {
    expect(grid).toContain('{ enabled: false, label: "Download the merged file", title: "Open Merge with a file and choose the file to download it", onClick: () => {} }');
  });
});

describe("the page's own download (review #7168 W3)", () => {
  it("the dialog hands over the export form after a Show, naming the file the Show made", () => {
    const st = body(dialog, "async function stage(", "async function showNow(");
    expect(st).toMatch(/const form = exportForm\(\);\s*if \(b\?\.fileId && !fileId\) form\.set\("fileId", String\(b\.fileId\)\);/);
    expect(st.indexOf("onMergeForm({")).toBeLessThan(st.indexOf("if (o.close) close();"));
    expect(grid).toContain("onMergeForm={(f) => { dropMergeForm(); setMergeForm(f); }}");
  });
  it("is dropped with FM off and Live; a late reply never starts a download", () => {
    const drop = body(grid, "if (showFileChanges && !liveMode) return;\n    outboundSeq.current++;", "}, [");
    expect(drop).toContain("dropMergeForm();");
    const dl = body(grid, "const downloadMergedHere = useCallback(", "}, [mergeForm, mergeDownloading]);");
    expect(dl).toContain("const stale = () => my !== mergeSeq.current || !printMountedRef.current;");
    expect(dl).toContain("browserExportEnv(), stale);");
    expect(dl).toContain("mergeOutcome.current?.release();");
    const ask = body(grid, "const askMergeCount = useCallback(", "}, [mergeForm, mergeTotal, assignmentMap]);");
    expect(ask).toContain("if (my !== mergeCountSeq.current || !printMountedRef.current) return;");
  });
  it("a history Undo reloads, never over a Live sandbox", () => {
    // Review #7182: one Live-aware handler (undoneOnPage, tested in grid-keys-off-993) for both histories.
    expect(grid).toContain("const mergeUndone = useCallback(() => undoneOnPage(() => liveModeRef.current), []);");
    expect(grid).toContain("onUndone={mergeUndone} />");
  });
});
