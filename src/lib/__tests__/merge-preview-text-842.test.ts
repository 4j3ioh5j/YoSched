import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { changesWord, previewSummary, outboundMarks, previewAnswerApplies } from "../merge-preview-text";
import type { ExportPreview } from "../merge-export-diff";

// Card #842: the words and marks for what "Download the merged file" will change.

const P = (over: Partial<ExportPreview> = {}): ExportPreview => ({ layout: "original", total: 0, cells: [], cellCount: 0, other: [], otherCount: 0, removed: [], removedCount: 0, outsideCount: 0, truncated: false, ...over });

describe("previewSummary", () => {
  it("nothing changes", () => expect(previewSummary(P())).toBe("The merged file will be the same as your file."));
  it("names each part", () => {
    expect(previewSummary(P({ total: 5, cellCount: 2, cells: [{ staffId: "a", date: "2026-01-02", value: "OR" }, { staffId: "a", date: "2026-01-03", value: "X" }], otherCount: 2, removedCount: 1 })))
      .toBe('5 cells of your file will change: 2 people\'s days (marked "code →" on the schedule), 2 in other columns, 1 no longer in the file.');
  });
  it("YoSched's layout says the download is a new file", () => {
    expect(previewSummary(P({ layout: "yosched", total: 1, cellCount: 1, cells: [{ staffId: "a", date: "2026-01-02", value: "OR" }] })))
      .toBe('The download is a new file in YoSched\'s layout. 1 cell of your file will change: 1 person\'s day (marked "code →" on the schedule).');
  });
  it("review #5765: a cut list says so, so incomplete marks never look complete", () => {
    expect(previewSummary(P({ total: 9, cellCount: 9, cells: [{ staffId: "a", date: "2026-01-02", value: "OR" }], truncated: true })))
      .toContain("Only the first 1 of 9 people's days can be marked.");
  });
  it("changesWord", () => { expect(changesWord(1)).toBe("1 change"); expect(changesWord(0)).toBe("0 changes"); });
});

describe("outboundMarks and previewAnswerApplies", () => {
  it("marks by the grid's cell key with the file's new text, a blank included", () => {
    const m = outboundMarks(P({ cells: [{ staffId: "a", date: "2026-01-02", value: "OR" }, { staffId: "b", date: "2026-01-03", value: "" }] }));
    expect([...m]).toEqual([["a:2026-01-02", "OR"], ["b:2026-01-03", ""]]);
    expect(outboundMarks(null).size).toBe(0);
  });
  it("an answer counts only when newest, with FM on and outside Live", () => {
    expect(previewAnswerApplies(3, 3, true, false)).toBe(true);
    expect(previewAnswerApplies(2, 3, true, false)).toBe(false);
    expect(previewAnswerApplies(3, 3, false, false)).toBe(false);
    expect(previewAnswerApplies(3, 3, true, true)).toBe(false);
  });
});

describe("wiring (card #842)", () => {
  const grid = readFileSync(join(__dirname, "../../app/schedule-grid.tsx"), "utf8");
  const dialog = readFileSync(join(__dirname, "../../app/merge-file-dialog.tsx"), "utf8");
  it("the panel sends the download's own form to the preview, and a new file or choice drops the preview", () => {
    expect(dialog).toMatch(/async function downloadMerged\(\)[\s\S]*?const form = exportForm\(\);/);
    expect(dialog).toMatch(/async function previewMerged\(\)[\s\S]*?const form = exportForm\(\);[\s\S]*?fetch\("\/api\/schedule\/merge\/export\/preview"/);
    expect(dialog).toMatch(/const invalidate = useCallback\(\(\) => \{[\s\S]*?dropPreview\(\);/);
    expect(dialog).toContain("`Download the merged file (${changesWord(preview.total)})`");
  });
  it("review #5771: a new file or choice, Apply and Undo drop the preview in the panel AND on the schedule, pending answers included", () => {
    // One place drops it: the panel's preview, its pending request, and the schedule's copy.
    expect(dialog).toMatch(/const dropPreview = useCallback\(\(\) => \{\s*pvSeq\.current\+\+;\s*pvAbort\.current\?\.abort\(\);\s*setPreviewing\(false\);\s*setPreview\(null\);\s*onPreviewRef\.current\?\.\(null\);\s*\}, \[\]\);/);
    expect(dialog).toMatch(/const invalidate = useCallback\(\(\) => \{[\s\S]*?dropPreview\(\);[\s\S]*?\}, \[dropPreview\]\);/);
    // Apply and Undo change the schedule the download is built from: drop it before sending.
    expect(dialog).toMatch(/async function apply\(\) \{[\s\S]*?dropPreview\(\);[\s\S]*?await fetch\("\/api\/schedule\/merge\/apply"/);
    // Card #993 P5-2: Undo is the shared history list's; the dialog hands it dropPreview, called before the send.
    expect(dialog).toContain("onBeforeUndo={dropPreview}");
    expect(readFileSync(join(__dirname, "../../app/merge-history.tsx"), "utf8")).toMatch(/async function undo\(run: HistoryRun\) \{[\s\S]*?onBeforeUndo\?\.\(\);[\s\S]*?await fetch\(`\/api\/schedule\/merge\/runs\//);
    expect(dialog).toContain("onPreview?: (p: { preview: ExportPreview; rebuild: () => FormData } | null) => void;");
    // The schedule drops its marks, its pending refresh and its note on null.
    expect(grid).toMatch(/onPreview=\{\(p\) => \{ outboundSeq\.current\+\+; outboundAsked\.current = p \? assignmentMap : null; setOutbound\(p\); setOutboundNote\(null\); if \(p\) setFileChangesShown\(true\); dropMergeForm\(\); if \(p\) setMergeForm\(\{ rebuild: p\.rebuild, fileLabel: "the file" \}\); \}\}/);
  });
  it("the grid marks the cells bottom-left in teal, drops them with FM off or Live, and guards late answers", () => {
    expect(grid).toMatch(/<span\s+data-out-mark\s+data-print-hide\s+className="absolute bottom-0 left-0[^"]*text-teal-400"/);
    expect(grid).toMatch(/if \(showFileChanges && !liveMode\) return;\s*outboundSeq\.current\+\+;\s*setOutbound\(null\);/);
    expect(grid).toMatch(/if \(!previewAnswerApplies\(my, outboundSeq\.current, showFileChangesRef\.current, liveModeRef\.current\)\) return;[\s\S]*?if \(!r\.ok \|\| !b\?\.preview\) \{ setOutbound\(null\);/);
    expect(grid).toContain("const outMark = outMarks.get(cellKey);");
  });
});
