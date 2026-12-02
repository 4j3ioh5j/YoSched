import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Card #648 slice 5: in the collapsed (Print Columns) view, a hidden person's file change shows
// on the dedicated column carrying it, else their Other column, else the date row; a click lists
// each person's change and opens their conflict panel. Notes are display-only marks.

const grid = readFileSync(join(__dirname, "../schedule-grid.tsx"), "utf8");
const dialog = readFileSync(join(__dirname, "../file-change-panel-dialog.tsx"), "utf8");

describe("file changes of hidden people in the grid (card #648 slice 5)", () => {
  it("places are computed from the shown staff, the dedicated columns and (collapsed only) the Other columns", () => {
    const i = grid.indexOf("const filePlaces = useMemo(() => placeFileChanges({");
    expect(i).toBeGreaterThan(-1);
    const block = grid.slice(i, grid.indexOf("}), [", i));
    expect(block).toContain("shownStaff: new Set(gridStaff.map((p) => p.id))");
    expect(block).toContain("aggCols: printColumnsOnly ? printAggColumns : []");
    expect(block).toContain("notes: showFileChanges && !liveMode && pendingView ? pendingView.notes : []");
  });

  it("the Other, dedicated and date cells each carry their place's mark", () => {
    expect(grid).toContain("{fileSpot(`agg:${ci}:${date}`)}");
    expect(grid).toContain("{fileSpot(`ded:${st.id}:${date}`)}");
    expect(grid.split("{fileSpot(`row:${date}`, true)}").length - 1).toBe(2); // split and single date column
    // The Other cell is the containing block of the mark.
    expect(grid).toMatch(/`hidden relative px-0\.5 py-0\.5 text-center text-\[10px\]/);
  });

  it("a click on a place opens the list without selecting the cell; a single change opens its panel", () => {
    const i = grid.indexOf("const fileSpot = ");
    const fn = grid.slice(i, grid.indexOf("};\n", i));
    expect(fn).toMatch(/onMouseDown=\{\(e\) => \{ if \(opens\) e\.stopPropagation\(\); \}\}/);
    expect(fn).toMatch(/onClick=\{\(e\) => \{ if \(!opens\) return; e\.stopPropagation\(\); openFileGroup\(place\); \}\}/);
    expect(fn).toContain("data-print-hide");
    const o = grid.indexOf("const openFileGroup = useCallback(");
    const open = grid.slice(o, grid.indexOf("}, [", o));
    expect(open).toContain("if (keys.length === 1) openFilePanel(keys[0]);");
    expect(open).toContain("panelOpens({ canEdit, liveMode, showFileChanges }, fileMarks, k)");
  });

  it("the list is a modal over the grid, bound to its days, closed when nothing there opens, on Escape and on a pick", () => {
    expect(grid).toMatch(/gridModalOpen\(\{[^}]*showFilePanel: filePanelOpen \|\| fileGroupOpen[^}]*\}\)/);
    expect(grid).toContain("if (!fileGroup || fileGroup.from !== fileFrom || fileGroup.to !== fileTo) return [];");
    expect(grid).toContain("if (fileGroup && !fileGroupOpen) setFileGroup(null);");
    expect(grid).toContain("useEscape(() => setFileGroup(null));");
    expect(grid).toContain("onPick={(k) => { setFileGroup(null); openFilePanel(k); }}");
    expect(grid).toContain("{fileGroup && fileGroupOpen && (");
    expect(dialog).toContain("export function FileChangeGroupDialog(");
  });

  it("a shown person's notes are a display-only mark on their cell", () => {
    const i = grid.indexOf("data-file-note");
    expect(i).toBeGreaterThan(-1);
    const span = grid.slice(i, grid.indexOf("</span>", i));
    expect(span).not.toContain("onClick");
    expect(span).toContain("data-print-hide");
    expect(grid).toContain("const fileNotes = filePlaces.cellNotes.get(cellKey);");
  });

  it("the Other columns say who each day's members are (the place of a hidden person's change)", () => {
    const model = readFileSync(join(__dirname, "../../lib/print-month-model.ts"), "utf8");
    expect(model).toContain("return { id: c.id, label: c.label, initialsByDate, memberIdsByDate: c.memberIdsByDate };");
  });
});
