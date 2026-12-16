import { describe, it, expect } from "vitest";
import { pendingMonthCount, badgeText, autoOnDecision, barActions, barOnlyDone, fileBarModel, filesText, monthLabel } from "../file-merge-bar";
import type { FileMark, PendingView } from "../file-change-marks";

// Card #993 slice P4: the orange FM bar, the FM button's count and FM turning itself on.

const imports = [
  { id: "imp1", fileId: "f1", fileLabel: "", fileName: "jan.xlsx", stagedAt: "", stagedBy: "" },
  { id: "imp2", fileId: "f2", fileLabel: "Corey's copy", fileName: "corey.xlsx", stagedAt: "", stagedBy: "" },
  { id: "imp3", fileId: "f3", fileLabel: "", fileName: "march.xlsx", stagedAt: "", stagedBy: "" },
];
const pc = (importId: string, staffId: string, date: string) => ({ id: `${importId}-${staffId}-${date}`, importId, staffId, date }) as unknown as PendingView["cells"][number];
const view = (cells: PendingView["cells"], truncated = false): PendingView => ({ imports, cells, notes: [], truncated });

describe("pendingMonthCount", () => {
  it("counts people-and-days inside the month only, once each across files, hidden columns included", () => {
    const v = view([
      pc("imp1", "a", "2027-01-01"), pc("imp2", "a", "2027-01-01"), // same cell, two files: one
      pc("imp1", "b", "2027-01-31"),
      pc("imp1", "hidden", "2027-01-15"),
      pc("imp1", "a", "2026-12-31"), pc("imp1", "a", "2027-02-01"), // outside the month
    ]);
    expect(pendingMonthCount(v, 2027, 0)).toEqual({ count: 3, truncated: false });
  });
  it("ignores cells of an upload the read does not list", () => {
    expect(pendingMonthCount(view([pc("gone", "a", "2027-01-05")]), 2027, 0)).toEqual({ count: 0, truncated: false });
  });
  it("no read: no count; truncated: a floor", () => {
    expect(pendingMonthCount(null, 2027, 0)).toBeNull();
    expect(badgeText(pendingMonthCount(view([pc("imp1", "a", "2027-01-05")], true), 2027, 0))).toBe("1+");
  });
  it("badge: none for no read or zero", () => {
    expect(badgeText(null)).toBeNull();
    expect(badgeText({ count: 0, truncated: true })).toBeNull();
    expect(badgeText({ count: 4, truncated: false })).toBe("4");
  });
});

describe("autoOnDecision", () => {
  const base = { arrival: 1, handled: null, readArrival: 1, count: { count: 2 }, fmOn: false, liveMode: false, canEdit: true };
  it("turns FM on once for an arrival whose own read has changes", () => {
    expect(autoOnDecision(base)).toEqual({ turnOn: true, handled: true });
    expect(autoOnDecision({ ...base, handled: 1 })).toEqual({ turnOn: false, handled: false });
  });
  it("turning FM off sticks for the same arrival; the next arrival (even at the same month) is new", () => {
    expect(autoOnDecision({ ...base, handled: 1, fmOn: false }).turnOn).toBe(false);
    expect(autoOnDecision({ ...base, arrival: 3, readArrival: 3, handled: 1 }).turnOn).toBe(true);
  });
  it("A → B → A: a read started during an earlier visit (cached or late) never decides", () => {
    expect(autoOnDecision({ ...base, arrival: 3, readArrival: 1, handled: 1 })).toEqual({ turnOn: false, handled: false });
    expect(autoOnDecision({ ...base, arrival: 2, readArrival: 1 })).toEqual({ turnOn: false, handled: false });
    expect(autoOnDecision({ ...base, count: null })).toEqual({ turnOn: false, handled: false });
  });
  it("an arrival with no changes, or with FM already on, is handled without turning anything on", () => {
    expect(autoOnDecision({ ...base, count: { count: 0 } })).toEqual({ turnOn: false, handled: true });
    expect(autoOnDecision({ ...base, fmOn: true })).toEqual({ turnOn: false, handled: true });
  });
  it("an arrival in Live is used up: FM does not turn on when Live ends", () => {
    expect(autoOnDecision({ ...base, liveMode: true })).toEqual({ turnOn: false, handled: true });
    expect(autoOnDecision({ ...base, handled: 1 }).turnOn).toBe(false); // Live ended, same arrival
    expect(autoOnDecision({ ...base, canEdit: false }).turnOn).toBe(false);
  });
});

describe("barActions", () => {
  const m = (scope: "all" | "selected", a = 2, r = 3) => ({ scope, approve: { label: "", count: a }, reject: { label: "", count: r } });
  it("acts only on a good read, not while deciding", () => {
    expect(barActions(m("all"), "ok", false, false)).toEqual({ approve: true, reject: true });
    expect(barActions(m("all"), "reading", false, false)).toEqual({ approve: false, reject: false });
    expect(barActions(m("all"), "failed", false, false)).toEqual({ approve: false, reject: false });
    expect(barActions(m("all"), "ok", false, true)).toEqual({ approve: false, reject: false });
  });
  it("a cut-short read: \"all\" never acts, a selection still may", () => {
    expect(barActions(m("all"), "ok", true, false)).toEqual({ approve: false, reject: false });
    expect(barActions(m("selected"), "ok", true, false)).toEqual({ approve: true, reject: true });
  });
  it("nothing to decide: that button is off", () => {
    expect(barActions(m("all", 0, 1), "ok", false, false)).toEqual({ approve: false, reject: true });
  });
});

// Every proposal is "N", last agreed "D"; the page shows "D" unless NOW says otherwise.
const cell = (id: string, importId: string, staffId: string, date: string) => ({
  id, importId, staffId, date, class: "file-only", revision: `r-${id}`, version: "V",
  proposal: { kind: "shift", id: "N" }, baselineKnown: true, baseline: "D",
}) as unknown as FileMark["cells"][number];
const mark = (kind: FileMark["kind"], cells: FileMark["cells"]): FileMark => ({ kind, label: "", tip: "", cells, matchesNow: false, changedSince: false });
const J = (d: number) => `2027-01-${String(d).padStart(2, "0")}`;
const marks = new Map<string, FileMark>([
  [`a:${J(3)}`, mark("change", [cell("c1", "imp1", "a", J(3))])],
  [`b:${J(3)}`, mark("change", [cell("c2", "imp1", "b", J(3))])],
  // Both sides changed since they agreed (YoSched shows X): Approve skips it, Reject doesn't.
  [`c:${J(4)}`, mark("change", [cell("c3", "imp1", "c", J(4))])],
  // Two files disagree: both skip it.
  [`d:${J(5)}`, mark("files-disagree", [cell("c4", "imp1", "d", J(5)), cell("c5", "imp2", "d", J(5))])],
  // A hidden column: counted apart, never acted on by "all".
  [`h:${J(6)}`, mark("change", [cell("c6", "imp1", "h", J(6))])],
  // The grid shows a few days of February: never part of January's bar.
  [`a:2027-02-01`, mark("change", [cell("c7", "imp3", "a", "2027-02-01")])],
]);
const nowOf = (staffId: string) => (staffId === "c" ? "X" : "D");
const shown = ["a", "b", "c", "d"];
const model = (selection: string[] = []) => fileBarModel({ marks, year: 2027, month: 0, shownStaffIds: shown, selection: new Set(selection), nowOf, imports });

describe("fileBarModel", () => {
  it("all: the month's changes in shown columns; the counts follow the decision's own rule", () => {
    const m = model();
    expect(m.month).toBe("January 2027");
    expect(m.scope).toBe("all");
    expect(m.changes).toBe(4);
    expect(m.hidden).toBe(1);
    expect(m.needChoice).toBe(2);
    expect(m.targets.map((t) => t.staffId).sort()).toEqual(["a", "b", "c", "d"]);
    expect(m.approve).toEqual({ label: "Approve all 2", count: 2 });
    expect(m.reject).toEqual({ label: "Reject all", count: 3 });
  });
  it("files: those with changes this month, in the server's order, label before file name", () => {
    expect(model().files).toEqual(["jan.xlsx", "Corey's copy"]);
    expect(filesText(model().files)).toBe("jan.xlsx + 1 more");
    expect(filesText(["a.xlsx"])).toBe("a.xlsx");
    expect(filesText([])).toBeNull();
  });
  it("a selection holding changes: the buttons act on it only", () => {
    const m = model([`a:${J(3)}`, `c:${J(4)}`, `zz:${J(9)}`]);
    expect(m.scope).toBe("selected");
    expect(m.targets).toEqual([{ staffId: "a", date: J(3) }, { staffId: "c", date: J(4) }]);
    expect(m.approve).toEqual({ label: "Approve 1 selected", count: 1 });
    expect(m.reject).toEqual({ label: "Reject 2 selected", count: 2 });
  });
  it("a selection without changes is not a scope: the buttons act on all", () => {
    expect(model([`zz:${J(9)}`]).scope).toBe("all");
  });
  it("only choices left: nothing to approve, so the count says 0", () => {
    const m = model([`d:${J(5)}`]);
    expect(m.approve.count).toBe(0);
    expect(m.reject.count).toBe(0);
    expect(m.needChoice).toBe(1);
  });
  it("an empty month", () => {
    const m = fileBarModel({ marks: new Map(), year: 2027, month: 1, shownStaffIds: shown, selection: new Set(), nowOf, imports });
    expect(m).toMatchObject({ month: "February 2027", changes: 0, hidden: 0, files: [], approve: { count: 0 }, reject: { count: 0 } });
  });
  it("only Done: an empty month with a good, whole read, unless a selected edge day holds a change", () => {
    // January with nothing waiting; the grid also shows Feb 1, which has a change.
    const edge = new Map([[`a:2027-02-01`, marks.get(`a:2027-02-01`)!]]);
    const jan = (selection: string[]) => fileBarModel({ marks: edge, year: 2027, month: 0, shownStaffIds: shown, selection: new Set(selection), nowOf, imports });
    expect(barOnlyDone(jan([]), "ok", false)).toBe(true);
    expect(barOnlyDone(jan([]), "reading", false)).toBe(false);
    expect(barOnlyDone(jan([]), "failed", false)).toBe(false);
    expect(barOnlyDone(jan([]), "ok", true)).toBe(false);
    const sel = jan([`a:2027-02-01`]);
    expect(sel.scope).toBe("selected");
    expect(sel.approve).toEqual({ label: "Approve 1 selected", count: 1 });
    expect(barOnlyDone(sel, "ok", false)).toBe(false);
    expect(barActions(sel, "ok", false, false)).toEqual({ approve: true, reject: true });
  });
  it("month labels", () => {
    expect(monthLabel(2026, 11)).toBe("December 2026");
  });
});
