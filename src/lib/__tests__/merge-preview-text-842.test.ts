import { describe, it, expect } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

// Card #842 showed what "Download the merged file" would change (teal "code →" marks on the schedule).
// Card #1030 S2: the file is exported from Export › In the original file's layout, so the download, its
// count and the marks left Import and the page. The preview route stays for older tabs (card #852 tests).

const app = (f: string) => readFileSync(join(__dirname, "../../app", f), "utf8");

describe("card #1030 S2: the merged-file preview left the page and Import", () => {
  it("the words-and-marks module is gone", () => {
    expect(existsSync(join(__dirname, "../merge-preview-text.ts"))).toBe(false);
  });
  it("the grid has no teal marks, no outbound preview and no merged-file download", () => {
    const grid = app("schedule-grid.tsx");
    for (const gone of ["data-out-mark", "data-out-summary", "outMarks", "outbound", "previewAnswerApplies", "downloadMergedHere", "askMergeCount", "mergeTotal", "data-merge-retry", "merge-preview-text"]) {
      expect(grid, gone).not.toContain(gone);
    }
    expect(grid).not.toMatch(/\/api\/schedule\/merge\/export/);
  });
  it("Import asks no preview and makes no download", () => {
    const dialog = app("merge-file-dialog.tsx");
    for (const gone of ["previewMerged", "downloadMerged", "dropPreview", "onPreview", "startDownloads", "data-merge-download", "merge-preview-text"]) {
      expect(dialog, gone).not.toContain(gone);
    }
    // Mark as saved stays (…/merge/exports/<id>/confirm); the export route itself is never called here.
    expect(dialog).not.toMatch(/\/api\/schedule\/merge\/export(?!s\/)/);
    expect(dialog).toContain("/api/schedule/merge/exports/");
  });
  it("a new file or choice, or an Undo, still tells the page its held workbook no longer holds", () => {
    const dialog = app("merge-file-dialog.tsx");
    expect(dialog).toMatch(/const invalidate = useCallback\(\(\) => \{[\s\S]*?onFormStaleRef\.current\?\.\(\);[\s\S]*?\}, \[\]\);/);
    expect(dialog).toContain("onBeforeUndo={invalidate}");
    expect(app("schedule-grid.tsx")).toContain("onFormStale={() => setMergeForm(null)}");
  });
});
