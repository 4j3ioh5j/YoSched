import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #648 slice 2: the merge window's "Show on the schedule" and the grid's FM toggle (card #841: was FL).
const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const dialog = readFileSync(join(__dirname, "../merge-file-dialog.tsx"), "utf8");
const body = (src: string, start: string, end: string) => { const i = src.indexOf(start); expect(i).toBeGreaterThan(-1); return src.slice(i, src.indexOf(end, i)); };

describe("the grid's FM toggle (card #841: was FL)", () => {
  it("is a button beside RQ, remembered per browser, restored after hydration (not in useState's initializer)", () => {
    expect(grid).toMatch(/>\s*FM\s*(<|\{)/);
    expect(grid).toContain('"yosched:showFileChanges"');
    expect(grid).not.toMatch(/useState\([^)]*\n?[^)]*yosched:showFileChanges/);
    expect(grid.indexOf(">\n            FM")).toBeGreaterThan(grid.indexOf("RQ{showRequests"));
  });
  it("reads the pending changes of the shown days outside Live, for an editor (card #993: FM off too, unless refused); a stale reply is dropped", () => {
    const e = body(grid, "const arrival = arrivalRef.current;", "}, [");
    expect(grid).toContain("if (liveMode || !canEdit || (!showFileChanges && pendingForbidden)) return; // the marks below ignore an earlier read");
    expect(e).toContain("/api/schedule/merge/pending?start=");
    expect(e).toMatch(/return \(\) => \{ live = false; ac\.abort\(\); \};/);
    expect(e).toMatch(/if \(!live\) return;/);
  });
  it("draws no mark in Live mode, and never in print", () => {
    expect(body(grid, "const fileMarks = useMemo", "]);")).toMatch(/showFileChanges && !liveMode && pendingView/);
    const mark = body(grid, "data-file-mark", ">");
    expect(mark).toContain("data-print-hide");
  });
  it("looks unlike a request: orange, a dashed ring", () => {
    expect(grid).toMatch(/fileMark[^\n]*outline: "1px dashed/);
    expect(body(grid, "data-file-mark", "</span>")).toMatch(/text-orange-/);
  });
});

describe("the merge window's Show on the schedule", () => {
  it("posts the review's form to the stage route with a stage key and the review's import key", () => {
    const s = body(dialog, "async function stage(", "\n  }\n");
    expect(s).toContain('fetch("/api/schedule/merge/stage"');
    expect(s).toMatch(/form\.set\("stageKey", stageKeys\.current\.take\(\)\)/);
    expect(s).toMatch(/form\.set\("importKey", rv\.importKey\)/);
    expect(s).toMatch(/form\.set\("newFileName"/);
    expect(s).toMatch(/onStaged\?\.\(/);
  });
  it("one stage key per input, so a retry after a lost reply shows the same changes (card #993 P3a: not per compare)", () => {
    expect(body(dialog, "async function post(", "\n  }\n")).not.toMatch(/stageKey/);
    expect(body(dialog, "const invalidate = useCallback", "}, [")).toMatch(/stageKeys\.current\.reset\(\);/);
  });
  it("needs a named file and a compared review", () => {
    const btn = dialog.slice(dialog.lastIndexOf("<button", dialog.indexOf('onClick={() => void stage(review, "stay")}')), dialog.indexOf('onClick={() => void stage(review, "stay")}'));
    expect(btn).toMatch(/!named/);
    expect(btn).toMatch(/notCompared/);
    expect(dialog).toContain("Show on the schedule");
  });
});

// Review #3829 follow-up: a "Show on the schedule" reply that lands after the file, its name or the
// review changed never puts its file identity into the new choice.
describe("a late Show on the schedule reply", () => {
  it("every change of input bumps the stage sequence; the name box too", () => {
    expect(body(dialog, "const invalidate = useCallback", "}, [])")).toMatch(/stageSeq\.current\+\+;/);
    expect(dialog).toMatch(/onChange=\{\(e\) => \{ stageSeq\.current\+\+;[^}]*setChoice\(\{ fileId: "", name: e\.target\.value, by: "user" \}\); \}\}/);
  });
  it("the reply adopts the file id and shows its note only while it is the newest", () => {
    const s = body(dialog, "async function stage(", "\n  }\n");
    expect(s).toMatch(/const my = \+\+stageSeq\.current;/);
    // Card #993 P3a: "current" is the same check (review #7064).
    expect(s).toMatch(/const current = my === stageSeq\.current;/);
    expect(s).toMatch(/if \(!current\) return;[^\n]*\n[\s\S]*setChoice\(\{ fileId: id, name, by: "made" \}\)/);
    expect(s.indexOf("if (!current) return;")).toBeLessThan(s.indexOf("setStageNote(["));
    // The changes are stored either way: the schedule still reads them again.
    expect(s.indexOf("onStaged?.(")).toBeLessThan(s.indexOf("if (!current) return;"));
  });
});

// Review #3831 follow-up: renaming a new file while its changes are being stored makes a new
// request (a new stage key), and a file made by a request keeps the name that request sent.
describe("renaming during Show on the schedule", () => {
  it("a new name is a new stage key, so a retry never replays the earlier name's file", () => {
    expect(dialog).toMatch(/onChange=\{\(e\) => \{ stageSeq\.current\+\+; stageKeys\.current\.reset\(\); setChoice\(\{ fileId: "", name: e\.target\.value, by: "user" \}\); \}\}/);
  });
  it("Show on the schedule and Apply label a new file with the server's name, else the name they sent", () => {
    for (const fn of ["async function stage(", "async function apply("]) {
      const s = body(dialog, fn, "\n  }\n");
      // Card #993 P2: the name sent is the box's, else the file's own name (never empty).
      expect(s).toMatch(/const sentName = newName;/);
      // Review #3833: the server's name for the file first (a replay may be of an earlier name).
      expect(s).toMatch(/const name = typeof b\.fileLabel === "string" \? b\.fileLabel : sentName;/);
      // Review #7049: the file is listed under that name in the dialog's own list of files it made.
      expect(s).toMatch(/\[\.\.\.m, \{ id, name \}\]/);
      expect(s).not.toMatch(/const name = newFileName\.trim\(\);/);
    }
  });
});

