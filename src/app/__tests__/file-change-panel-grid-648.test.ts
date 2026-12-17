import { describe, it, expect } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { gridModalOpen } from "@/lib/grid-modal-guard";

// Card #648 slice 4: clicking an FM mark opens the conflict panel. It is a modal over the grid
// (the grid's keys stay quiet), it closes on Live mode, a month change, FM off, a mark that is
// gone, Escape and unmount, and a late reply never lands in another cell's panel.

const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const dialogPath = join(__dirname, "../file-change-panel-dialog.tsx");

describe("the conflict panel in the grid (card #648 slice 4)", () => {
  it("is a modal over the grid", () => {
    const none = { showVersions: false, showAlerts: false, showHelp: false, showExport: false, showMerge: false, showIoMenu: false, showFilePanel: false, showConfirm: false, showPairings: false, showMergeHistory: false, showFmMore: false, showConnector: false };
    expect(gridModalOpen(none)).toBe(false);
    expect(gridModalOpen({ ...none, showFilePanel: true })).toBe(true);
    expect(grid).toMatch(/gridModalOpen\(\{[^}]*showFilePanel: filePanelOpen[^}]*\}\)/);
  });

  it("a click on a mark opens it, without selecting or editing the cell behind", () => {
    const i = grid.indexOf("data-file-mark={fileMark.kind}");
    const span = grid.slice(i, grid.indexOf("</span>", i));
    expect(span).toMatch(/onMouseDown=\{\(e\) => \{ if \(markOpens\) e\.stopPropagation\(\); \}\}/);
    expect(span).toMatch(/onClick=\{\(e\) => \{ if \(!markOpens\) return; e\.stopPropagation\(\); openFilePanel\(cellKey\); \}\}/);
    expect(grid).toMatch(/const markOpens = !!fileMark && panelOpens\(\{ canEdit, liveMode, showFileChanges \}, fileMarks, cellKey\);/);
  });

  it("is shown only while its mark is, on the days it was opened for, and its state is dropped otherwise", () => {
    expect(grid).toMatch(/const filePanelOpen = !!filePanel && filePanel\.from === fileFrom && filePanel\.to === fileTo && panelOpens\(\{ canEdit, liveMode, showFileChanges \}, fileMarks, filePanel\.key\);/);
    expect(grid).toMatch(/if \(filePanel && !filePanelOpen\) setFilePanelState\(null\);/);
    expect(grid).toMatch(/useEscape\(\(\) => setFilePanelState\(null\)\);/);
    // Unmount drops it too, so a late reply finds no panel.
    expect(grid).toMatch(/useEffect\(\(\) => \(\) => \{ filePanelRef\.current = null; \}, \[\]\);/);
  });

  it("an action is sent once, through the shared loop, and its reply is bound to the panel that asked", () => {
    const i = grid.indexOf("const handleFilePanelAction = useCallback(");
    expect(i).toBeGreaterThan(-1);
    const body = grid.slice(i, grid.indexOf("}, [", i));
    expect(body).toMatch(/if \(!p \|\| fileDeciding\.current \|\| liveModeRef\.current\) return;/);
    // Card #841: the same check guards the confirmation dialog (fileSendDeps(alive)).
    expect(body).toContain("const alive = () => printMountedRef.current && !liveModeRef.current && filePanelRef.current?.id === p.id;");
    expect(body).toContain("await sendFileBatches(action.batches, fileSendDeps(alive), alive)");
    expect(body).toMatch(/if \(!printMountedRef\.current\) return;/);
    expect(body).toMatch(/if \(r\.wrote\) \{[^}]*if \(liveModeRef\.current\) \{ window\.alert\(FILE_WROTE_IN_LIVE\); return; \}\s*window\.location\.reload\(\);/);
    // The keys' path too: a reload never drops a Live sandbox opened while the reply was on its way.
    const k = grid.indexOf("const handleFileDecide = useCallback(");
    expect(grid.slice(k, grid.indexOf("}, [", k))).toMatch(/if \(liveModeRef\.current\) \{ window\.alert\(FILE_WROTE_IN_LIVE\); return; \}\s*window\.location\.reload\(\);/);
    expect(body).toMatch(/if \(filePanelRef\.current\?\.id !== p\.id\) return;/);
    // The keys and buttons use the same loop.
    const d = grid.indexOf("const handleFileDecide = useCallback(");
    expect(grid.slice(d, grid.indexOf("}, [", d))).toContain("await sendFileBatches(plan.batches, fileSendDeps(alive), alive)");
  });

  it("the dialog shows the model's lines and one button per action, disabled while busy", () => {
    expect(existsSync(dialogPath)).toBe(true);
    const dialog = readFileSync(dialogPath, "utf8");
    expect(dialog).toMatch(/model\.lines\.map/);
    expect(dialog).toMatch(/model\.actions\.map/);
    expect(dialog).toMatch(/disabled=\{busy\}/);
    expect(grid).toMatch(/<FileChangePanelDialog[\s\S]{0,600}onAction=\{handleFilePanelAction\}/);
  });
});
