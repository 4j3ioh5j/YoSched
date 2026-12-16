import { describe, it, expect } from "vitest";
import { needsChoice, planFileDecisions, yoschedOnlyNow } from "../file-change-decide";
import { fileChangeMarks, type FileMark, type PendingView } from "../file-change-marks";
import { listRows, listCounts } from "../file-merge-list";
import { fileBarModel } from "../file-merge-bar";
import { panelModel } from "../file-change-panel";
import { stagedMergeNote } from "../merge-skip";

// Card #1015: on the FM path a "yosched-only" change (the file still holds the last agreed value,
// YoSched changed it since) needs the cell's choice to approve, unless Settings › File merge
// "Changed only in YoSched" is "Take the file's" (the view's askYoschedOnly false). Classed against
// what the page shows NOW. One rule (needsChoice) behind Approve, the bar's counts, the List's
// Conflicts filter and its ✓ routing. A view from an older server (no askYoschedOnly) asks.

const D = "2027-01-04";
const imports: PendingView["imports"] = [{ id: "imp1", fileId: "f1", fileLabel: "Shared", fileName: "Shared.xlsx", stagedAt: "2027-01-01T00:00:00.000Z", stagedBy: "The owner" }];
// File D = last agreed D; the page shows E (YoSched changed it).
const yOnly = { id: "c1", importId: "imp1", staffId: "a", date: D, class: "yosched-only", proposal: { kind: "shift", id: "d" } as const, proposalKey: "shift:d",
  baselineKnown: true, baseline: "d", yoschedAtStage: "e", dedIds: [], revision: "r1", now: "e", version: "V", changedSince: false };
// A plain file change: file D, agreed E, YoSched E.
const plain = { ...yOnly, id: "c2", staffId: "b", class: "file-only", baseline: "e" };
const view = (ask?: boolean): PendingView => ({ imports, cells: [yOnly, plain], notes: [], truncated: false, ...(ask === undefined ? {} : { askYoschedOnly: ask }) });
const NOW: Record<string, string | null> = { a: "e", b: "e" };
const nowOf = (staffId: string) => NOW[staffId] ?? null;
const code = (id: string | null) => (id ? id.toUpperCase() : "blank");
const marksOf = (v: PendingView) => fileChangeMarks(v, code, nowOf);
const both = [{ staffId: "a", date: D }, { staffId: "b", date: D }];

describe("card #1015: yosched-only changes need a choice on the FM path", () => {
  it("yoschedOnlyNow: the file holds the agreed value and the page shows something else; not when unknown, options, or YoSched already has the file's", () => {
    const m = marksOf(view(true)).get(`a:${D}`)!;
    expect(yoschedOnlyNow(m.cells[0], "e")).toBe(true);
    expect(yoschedOnlyNow(m.cells[0], "d")).toBe(false);
    expect(yoschedOnlyNow({ ...m.cells[0], baselineKnown: false, baseline: null }, "e")).toBe(false);
    expect(yoschedOnlyNow({ ...m.cells[0], proposal: { kind: "options", values: ["d", null] } }, "e")).toBe(false);
    // Blank in the file, blank agreed, YoSched has a shift.
    expect(yoschedOnlyNow({ ...m.cells[0], proposal: { kind: "none" }, baseline: null }, "e")).toBe(true);
  });

  it("marks carry the view's askYoschedOnly; an older server's view (absent) asks", () => {
    expect(marksOf(view(true)).get(`a:${D}`)!.askYoschedOnly).toBe(true);
    expect(marksOf(view(false)).get(`a:${D}`)!.askYoschedOnly).toBe(false);
    expect(marksOf(view()).get(`a:${D}`)!.askYoschedOnly).toBe(true);
  });

  it("approve needs a choice when asking (or absent); reject never does; Take the file's approves it plainly", () => {
    for (const v of [view(true), view()]) {
      const m = marksOf(v).get(`a:${D}`)!;
      expect(needsChoice(m, "e", "approve")).toBe(true);
      expect(needsChoice(m, "e", "reject")).toBe(false);
      // YoSched back at the agreed value: a plain change again.
      expect(needsChoice(m, "d", "approve")).toBe(false);
      const p = planFileDecisions(marksOf(v), both, "approve", nowOf);
      expect(p.needChoice).toBe(1);
      expect(p.batches.flatMap((b) => b.decisions.map((d) => d.cellId))).toEqual(["c2"]);
    }
    const m = marksOf(view(false)).get(`a:${D}`)!;
    expect(needsChoice(m, "e", "approve")).toBe(false);
    expect(planFileDecisions(marksOf(view(false)), both, "approve", nowOf).batches.flatMap((b) => b.decisions.map((d) => d.cellId))).toEqual(["c1", "c2"]);
  });

  it("the bar's counts and the List's Conflicts filter agree; the List says why", () => {
    const marks = marksOf(view(true));
    const o = { marks, year: 2027, month: 0, shownStaffIds: ["a", "b"], nowOf };
    const rows = listRows(o);
    expect(listCounts(rows)).toMatchObject({ all: 2, conflicts: 1 });
    expect(rows.find((r) => r.staffId === "a")).toMatchObject({ choice: { approve: true, reject: false }, reason: "Only YoSched changed it" });
    const bar = fileBarModel({ ...o, selection: new Set(), imports });
    expect(bar).toMatchObject({ changes: 2, needChoice: 1, approve: { count: 1 } });
  });

  it("the tooltip and the choice panel say what happened; the panel's Take sends the cell's choice", () => {
    const m = marksOf(view(true)).get(`a:${D}`)!;
    expect(m.tip).toContain("YoSched changed this since the file last agreed; the file still has the old value");
    expect(marksOf(view(true)).get(`b:${D}`)!.tip).not.toContain("the file still has the old value");
    const pm = panelModel(m, "e", code, () => "Shared");
    expect(pm.title).toBe("YoSched changed this since it last agreed with the file");
    const take = pm.actions.find((a) => a.id.startsWith("take:"))!;
    expect(take.batches).toEqual([{ importId: "imp1", decisions: [{ cellId: "c1", revision: "r1", action: "approve", version: "V" }], conflictAck: ["c1"] }]);
    expect(pm.actions[0]).toMatchObject({ id: "keep", label: "Keep YoSched's (E)" });
  });

  it("the Show's note counts the cells it kept", () => {
    expect(stagedMergeNote({ pending: 3, notes: 0, keptYosched: 1 })).toBe("1 cell changed only in YoSched was kept as YoSched has it (Settings › File merge)");
    expect(stagedMergeNote({ pending: 0, notes: 0, keptYosched: 2 })).toBe("Nothing to show from the file. 2 cells changed only in YoSched were kept as YoSched has them (Settings › File merge)");
    expect(stagedMergeNote({ pending: 3, notes: 0, keptYosched: 0 })).toBeNull();
    expect(stagedMergeNote({ pending: 3, notes: 0 })).toBeNull();
  });
});
