import { describe, it, expect } from "vitest";
import { placeFileChanges, type PlaceInput } from "../file-change-places";
import { fileChangeMarks, type PendingView } from "../file-change-marks";

// Card #648 slice 5: in the collapsed (Print Columns) view a person's own column may be hidden.
// Their file change then shows where the page still shows them: on the dedicated column that
// carries the change, else on the Other column they belong to that day, else on the date row.
// Notes (what the file shows but does not import) are display-only marks with a tooltip.

const D = "2026-12-05";
const imp = { id: "imp1", fileId: "f1", fileLabel: "December.xlsx", fileName: "December.xlsx", stagedAt: "", stagedBy: "" };
const cell = (staffId: string, over: Partial<PendingView["cells"][number]> = {}): PendingView["cells"][number] => ({
  id: `c-${staffId}`, importId: "imp1", staffId, date: D, class: "conflict", proposal: { kind: "shift", id: "ICU" }, proposalKey: "shift:ICU",
  baselineKnown: true, baseline: null, yoschedAtStage: null, dedIds: [], revision: "r", now: null, version: null, changedSince: false, ...over,
});
const view = (cells: PendingView["cells"], notes: PendingView["notes"] = []): PendingView => ({ imports: [imp], cells, notes, truncated: false });
const codes: Record<string, string> = { ICU: "ICU", N: "N", D: "D" };
const ini: Record<string, string> = { a: "AB", b: "CD", c: "EF", s: "GH" };
function input(v: PendingView, over: Partial<PlaceInput> = {}): PlaceInput {
  return {
    marks: fileChangeMarks(v, (id) => codes[id] ?? "?", () => null),
    notes: v.notes,
    shownStaff: new Set(["s"]),
    dedCols: ["ICU"],
    aggCols: [{ id: "other", memberIdsByDate: { [D]: ["c"] } }],
    initials: (id) => ini[id] ?? "?",
    code: (id) => (id ? codes[id] ?? "?" : "blank"),
    fileLabel: () => "December.xlsx",
    ...over,
  };
}

describe("placeFileChanges", () => {
  it("a shown person's change stays on their own cell (no extra place)", () => {
    const r = placeFileChanges(input(view([cell("s", { dedIds: ["ICU"] })])));
    expect(r.places.size).toBe(0);
  });

  it("a hidden person's change from a dedicated column shows there as +AB −CD, in initials order", () => {
    const v = view([
      cell("b", { dedIds: ["ICU"], proposal: { kind: "none" }, proposalKey: "none", now: "ICU" }),
      cell("a", { dedIds: ["ICU"] }),
    ]);
    const r = placeFileChanges(input(v));
    const p = r.places.get(`ded:ICU:${D}`)!;
    expect(p.label).toBe("+AB −CD");
    expect(p.keys).toEqual([`a:${D}`, `b:${D}`]);
    expect(p.tip).toContain("AB: File change");
    expect(p.tip).toContain("CD: File change");
    expect(r.places.size).toBe(1);
  });

  it("a choice between values, or files that disagree, reads ± on the dedicated column", () => {
    const v = view([cell("a", { dedIds: ["ICU"], proposal: { kind: "options", values: ["ICU", "N"] }, proposalKey: "options:ICU,N" })]);
    expect(placeFileChanges(input(v)).places.get(`ded:ICU:${D}`)!.label).toBe("±AB");
  });

  it("a dedicated column that is not shown is skipped: the Other column the person belongs to that day", () => {
    const v = view([cell("c", { dedIds: ["CARD"], proposal: { kind: "shift", id: "N" }, proposalKey: "shift:N" })]);
    const p = placeFileChanges(input(v)).places.get(`agg:0:${D}`)!;
    expect(p.label).toBe("EF → N");
    expect(p.keys).toEqual([`c:${D}`]);
  });

  it("no dedicated or Other column for them that day: a badge on the date row", () => {
    const v = view([cell("a", { proposal: { kind: "shift", id: "N" }, proposalKey: "shift:N" }), cell("b", { proposal: { kind: "none" }, proposalKey: "none" })]);
    const p = placeFileChanges(input(v)).places.get(`row:${D}`)!;
    expect(p.label).toBe("AB → N, CD → blank");
    expect(p.keys).toEqual([`a:${D}`, `b:${D}`]);
  });

  it("with no Other columns (the regular view) a person not shown goes to the date row", () => {
    const v = view([cell("c", { proposal: { kind: "shift", id: "N" }, proposalKey: "shift:N" })]);
    const r = placeFileChanges(input(v, { aggCols: [] }));
    expect([...r.places.keys()]).toEqual([`row:${D}`]);
  });

  it("notes: a shown person's goes on their cell; columns' notes on their column; the rest on the date row; none opens the panel", () => {
    const notes: PendingView["notes"] = [
      { id: "n1", importId: "imp1", kind: "staff", columnId: null, staffId: "s", date: D, detail: { file: "N?", yosched: "D" } },
      { id: "n2", importId: "imp1", kind: "list", columnId: "other", staffId: null, date: D, detail: { onlyInFile: ["a"], onlyInYoSched: ["c"], unknown: ["ZZ"], text: "AB ZZ" } },
      { id: "n3", importId: "imp1", kind: "ded", columnId: "ICU", staffId: null, date: D, detail: { onlyInFile: [], onlyInYoSched: ["b"], unknown: [], text: "" } },
      { id: "n4", importId: "imp1", kind: "blank", columnId: null, staffId: "a", date: D, detail: { yosched: "N" } },
      { id: "n5", importId: "imp1", kind: "list", columnId: "gone", staffId: null, date: D, detail: { onlyInFile: ["a"], onlyInYoSched: [], unknown: [], text: "AB" } },
    ];
    const r = placeFileChanges(input(view([], notes)));
    expect(r.cellNotes.get(`s:${D}`)!.map((n) => n.id)).toEqual(["n1"]);
    expect(r.cellNotes.get(`s:${D}`)![0].tip).toBe('December.xlsx shows "N?" here (YoSched had D when the file was shown). This column is not imported.');
    const agg = r.places.get(`agg:0:${D}`)!;
    expect(agg.keys).toEqual([]);
    expect(agg.label).toBe("i");
    expect(agg.tip).toBe('December.xlsx: "AB ZZ"\nOnly in the file: AB\nOnly in YoSched: EF\nNot recognized: ZZ');
    expect(r.places.get(`ded:ICU:${D}`)!.tip).toBe('December.xlsx: (blank)\nOnly in YoSched: CD\nThis column is not imported.');
    const row = r.places.get(`row:${D}`)!;
    expect(row.keys).toEqual([]);
    expect(row.tip).toContain("December.xlsx leaves AB blank (YoSched had N when the file was shown). Nothing changes.");
    expect(row.tip).toContain('December.xlsx: "AB"');
  });

  it("a place with changes and notes keeps the changes' label and lists the notes in its tip", () => {
    const notes: PendingView["notes"] = [{ id: "n3", importId: "imp1", kind: "ded", columnId: "ICU", staffId: null, date: D, detail: { onlyInFile: [], onlyInYoSched: ["b"], unknown: [], text: "" } }];
    const r = placeFileChanges(input(view([cell("a", { dedIds: ["ICU"] })], notes)));
    const p = r.places.get(`ded:ICU:${D}`)!;
    expect(p.label).toBe("+AB");
    expect(p.tip).toContain("AB: File change");
    expect(p.tip).toContain("Only in YoSched: CD");
  });

  it("notes of an upload no longer listed are dropped", () => {
    const notes: PendingView["notes"] = [{ id: "n1", importId: "old", kind: "blank", columnId: null, staffId: "s", date: D, detail: { yosched: "N" } }];
    const r = placeFileChanges(input(view([], notes), { fileLabel: (id) => (id === "imp1" ? "December.xlsx" : null) }));
    expect(r.cellNotes.size + r.places.size).toBe(0);
  });
});
