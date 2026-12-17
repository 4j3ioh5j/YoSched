import { describe, it, expect } from "vitest";
import { listRows, listCounts, filterRows, rowAction, rowChange, LIST_MAX } from "../file-merge-list";
import { fileBarModel } from "../file-merge-bar";
import { planFileDecisions } from "../file-change-decide";
import type { FileMark } from "../file-change-marks";
import { downloadNameOf } from "../save-export";
import { undoNotes } from "../../app/merge-history";

// Card #993 P5-2: the List panel's rows are the FM bar's own, with the decision's own rule for what
// needs a choice (review #7168 W2: a change made on both sides is kind "change" but needs one).

type Cell = FileMark["cells"][number];
const cell = (o: Partial<Cell>): Cell => ({
  id: "c", importId: "imp1", staffId: "a", date: "2027-01-05", class: "file-only",
  proposal: { kind: "shift", id: "CALL" }, proposalKey: "s:CALL", baselineKnown: true, baseline: "X",
  yoschedAtStage: "X", dedIds: [], revision: "r1", now: "X", version: "v1", changedSince: false, ...o,
} as Cell);
const mark = (kind: FileMark["kind"], cells: Cell[], o: Partial<FileMark> = {}): FileMark => ({ kind, label: "→ CALL", tip: "", cells, matchesNow: false, changedSince: false, ...o });

// January 2027; columns a, b, c shown in that order; "hid" is a hidden column.
const now: Record<string, string | null> = {
  "a:2027-01-05": "X", "b:2027-01-05": "X", "c:2027-01-03": "X", "a:2027-01-09": "Y", "b:2027-01-20": "CALL", "hid:2027-01-07": "X", "a:2027-02-01": "X", "c:2027-01-12": "X",
};
const nowOf = (s: string, d: string) => now[`${s}:${d}`] ?? null;
const marks = new Map<string, FileMark>([
  ["a:2027-01-05", mark("change", [cell({})])], // a plain change
  ["b:2027-01-05", mark("files-disagree", [cell({ staffId: "b" }), cell({ staffId: "b", importId: "imp2", proposalKey: "s:D" })], { label: "→ 2 files" })],
  ["c:2027-01-03", mark("conflict", [cell({ staffId: "c", date: "2027-01-03", proposal: { kind: "options", values: ["CALL", "D"] } as Cell["proposal"] })])],
  // Kind "change", but YoSched moved X → Y since they agreed on X, and the file says CALL: needs a choice.
  ["a:2027-01-09", mark("change", [cell({ date: "2027-01-09" })], { changedSince: true })],
  ["b:2027-01-20", mark("change", [cell({ staffId: "b", date: "2027-01-20", baseline: "CALL" })], { matchesNow: true })],
  ["c:2027-01-12", mark("change", [cell({ staffId: "c", date: "2027-01-12", baselineKnown: false, baseline: null })])],
  ["hid:2027-01-07", mark("change", [cell({ staffId: "hid", date: "2027-01-07" })])],
  ["a:2027-02-01", mark("change", [cell({ date: "2027-02-01" })])],
]);
const o = { marks, year: 2027, month: 0, shownStaffIds: ["a", "b", "c"], nowOf };

describe("listRows", () => {
  const rows = listRows(o);
  it("the month's changes in the shown columns, by date then column order", () => {
    expect(rows.map((r) => r.key)).toEqual(["c:2027-01-03", "a:2027-01-05", "b:2027-01-05", "a:2027-01-09", "c:2027-01-12", "b:2027-01-20"]);
  });
  it("a change made on both sides counts as a conflict and ✓ opens its choice (W2)", () => {
    const r = rows.find((x) => x.key === "a:2027-01-09")!;
    expect(r.mark.kind).toBe("change");
    expect(r.choice).toEqual({ approve: true, reject: false });
    expect(r.reason).toBe("YoSched changed it too");
    expect(rowAction(r, "approve")).toBe("choose");
    expect(rowAction(r, "reject")).toBe("decide");
    expect(filterRows(rows, "conflicts").map((x) => x.key)).toContain("a:2027-01-09");
  });
  it("files that disagree need a choice both ways; a plain change and an unknown agreed value are decided", () => {
    const fd = rows.find((x) => x.key === "b:2027-01-05")!;
    expect([rowAction(fd, "approve"), rowAction(fd, "reject"), fd.reason]).toEqual(["choose", "choose", "The files disagree"]);
    const plain = rows.find((x) => x.key === "a:2027-01-05")!;
    expect([rowAction(plain, "approve"), plain.reason, plain.warning]).toEqual(["decide", "Changed in the file", false]);
    expect(rowAction(rows.find((x) => x.key === "c:2027-01-12")!, "approve")).toBe("decide");
    expect(rows.find((x) => x.key === "c:2027-01-03")!.reason).toBe("The file disagrees with itself");
  });
  it("warnings: changed since shown, or already matches", () => {
    expect(filterRows(rows, "warnings").map((x) => x.key)).toEqual(["a:2027-01-09", "b:2027-01-20"]);
    expect(rows.find((x) => x.key === "b:2027-01-20")!.reason).toBe("Already matches");
  });
  it("the counts are the bar's: All = changes, Conflicts = what Approve all skips", () => {
    const bar = fileBarModel({ ...o, selection: new Set(), imports: [] });
    const c = listCounts(rows);
    expect(c).toEqual({ all: 6, conflicts: 3, warnings: 2 });
    expect(bar.changes).toBe(c.all);
    expect(bar.needChoice).toBe(c.conflicts);
    expect(bar.hidden).toBe(1);
    expect(planFileDecisions(marks, rows.map((r) => ({ staffId: r.staffId, date: r.date })), "approve", nowOf).needChoice).toBe(c.conflicts);
  });
  it("the change text is now, then the mark's arrow", () => {
    expect(rowChange(rows.find((x) => x.key === "a:2027-01-05")!, (id) => id)).toBe("X → CALL");
    expect(rowChange({ ...rows[0], now: null }, (id) => id)).toBe("blank → CALL");
  });
  it("lists at most 500 at once", () => expect(LIST_MAX).toBe(500));
});

describe("the page's own download and the shared history", () => {
  it("names the file from Content-Disposition, the UTF-8 form first, else the fallback", () => {
    expect(downloadNameOf(`attachment; filename="a.xlsx"; filename*=UTF-8''J%C3%A4n.xlsx`, "x")).toBe("Jän.xlsx");
    expect(downloadNameOf(`attachment; filename="a.xlsx"`, "x")).toBe("a.xlsx");
    expect(downloadNameOf(null, "merged schedule")).toBe("merged schedule");
    expect(downloadNameOf(`attachment; filename*=UTF-8''%E0%A4; filename="b.csv"`, "x")).toBe("b.csv");
  });
  it("undo notes: nothing to say is null; each part said once", () => {
    expect(undoNotes({})).toBeNull();
    expect(undoNotes(null)).toBeNull();
    expect(undoNotes({ leftAlone: [1], agreedLeftAlone: 2, warnings: ["w1"] })).toBe(
      "1 cell was changed after the import (or the person or shift was deleted) and left as they are.\n\n2 agreed values were left as they are (agreed again since, or the file was forgotten).\n\nThe schedule now breaks these rules:\nw1");
  });
});
