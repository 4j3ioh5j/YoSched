import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { CLASS_LABEL, decidedText, eventText, monthLabel, proposalText, shiftMonth } from "../merge-timeline";
import { gridModalOpen } from "@/lib/grid-modal-guard";
import type { TimelineCell, TimelineEvent } from "@/lib/merge-timeline";

// Card #1030 S4: the File timeline's words and wiring. The read is tested on a real database in
// src/lib/__tests__/merge-timeline-db-1030.test.ts and the route in merge-timeline-route-1030.test.ts.
const src = (f: string) => readFileSync(join(__dirname, "..", f), "utf8");
const dialogSrc = src("merge-timeline.tsx");
const importSrc = src("merge-file-dialog.tsx");
const grid = src("schedule-grid.tsx");
const codeOf = (id: string) => ({ d: "D", e: "E" } as Record<string, string>)[id] ?? "?";
const cell = (c: Partial<TimelineCell>): TimelineCell => ({ staffId: "s1", date: "2027-01-04", class: "file-only", yosched: null, proposal: { kind: "none" }, status: "pending", decidedAt: null, decidedBy: null, deciderGone: false, ...c });

describe("months", () => {
  it("move across year edges and read as words", () => {
    expect(shiftMonth("2027-01", -1)).toBe("2026-12");
    expect(shiftMonth("2026-12", 1)).toBe("2027-01");
    expect(shiftMonth("2027-03", 12)).toBe("2028-03");
    expect(monthLabel("2027-01")).toBe("January 2027");
  });
});

describe("cells", () => {
  it("file values: a shift's code, blank, the choices of a file that disagrees with itself; an unknown shift is ?", () => {
    expect(proposalText({ kind: "shift", id: "d" }, codeOf)).toBe("D");
    expect(proposalText({ kind: "none" }, codeOf)).toBe("blank");
    expect(proposalText({ kind: "options", values: ["d", null, "e"] }, codeOf)).toBe("D or blank or E");
    expect(proposalText({ kind: "shift", id: "gone" }, codeOf)).toBe("?");
    expect(proposalText(null, codeOf)).toBe("?");
  });
  it("who decided: nothing while waiting; the name; a pruned decider said as such; a replaced cell has only its time", () => {
    expect(decidedText(cell({}))).toBe("");
    expect(decidedText(cell({ status: "approved", decidedAt: "2027-01-05T10:00:00Z", decidedBy: "Ann" }))).toMatch(/ · Ann$/);
    expect(decidedText(cell({ status: "rejected", decidedAt: "2027-01-05T10:00:00Z", deciderGone: true }))).toMatch(/ · no longer in the history$/);
    expect(decidedText(cell({ status: "superseded", decidedAt: "2027-01-05T10:00:00Z" }))).not.toContain("·");
  });
  it("every kind of difference has the FC List's words", () => {
    for (const k of ["file-only", "conflict", "yosched-only", "first-sync", "in-file-conflict"]) expect(CLASS_LABEL[k], k).toBeTruthy();
  });
});

describe("events", () => {
  const at = "2027-01-05T10:00:00Z";
  it("an import: who, the month's differences by kind and outcome, whole-import counts labeled, its fate", () => {
    const e: TimelineEvent = { kind: "import", id: "i", at, by: "Ann", fileName: "MD.xlsx", range: { start: "2027-01-01", end: "2027-01-31" }, differences: 3, byClass: { "file-only": 2, conflict: 1 }, byStatus: { approved: 1, pending: 2 }, agreed: 4, notImported: 2, keptYosched: 1, fate: "replaced", fateAt: at, cells: [] };
    const t = eventText(e);
    expect(t.title).toBe("Imported MD.xlsx (2027-01-01 to 2027-01-31) · Ann");
    expect(t.detail).toContain("3 differences this month (Changed in the file: 2, YoSched changed it too: 1)");
    expect(t.detail).toContain("Approved: 1, Waiting: 2");
    expect(t.detail).toContain("4 values already agreed");
    expect(t.detail).toContain("1 kept as YoSched has them (whole import)");
    expect(t.detail).toContain("2 not imported (whole import)");
    expect(t.detail).toContain("Replaced by a newer import of the file");
    expect(eventText({ ...e, fate: "nothing-to-decide", fateAt: at, differences: 0, byClass: {}, byStatus: {} }).detail).toContain("Nothing to decide");
  });
  it("a decision: the month's counts; once undone, the whole import's counts as recorded (review #7447 W1)", () => {
    const d: TimelineEvent = { kind: "decide", id: "r", at, by: "Cy", undo: "none", undoneAt: null, counts: { approved: 2, agreed: 1, rejected: 3 }, wholeImport: null };
    expect(eventText(d)).toEqual({ title: "Decided · Cy", detail: "2 approved, 1 approved (already matched), 3 rejected this month" });
    const u = eventText({ ...d, undo: "full", undoneAt: at, counts: null, wholeImport: { placed: 1, removed: 0, agreed: 1, skipped: 0, rejected: 1 } });
    expect(u.title).toMatch(/^Decided · Cy · Undone /);
    expect(u.detail).toBe("Whole import, as recorded: 1 cell, 1 agreed, 1 rejected");
    expect(eventText({ ...d, undo: "partial", undoneAt: at, counts: null, wholeImport: {} }).title).toMatch(/Partly undone/);
  });
  it("an export: layout, cells, and whether (and how) it was marked as saved", () => {
    const x: TimelineEvent = { kind: "export", id: "x", at, fileName: "MD merged.xlsx", layout: "original", range: { start: "2027-01-01", end: "2027-01-31" }, cells: 40, saved: null, savedAt: null, stampUndone: false };
    expect(eventText(x).title).toBe("Exported MD merged.xlsx (the file's own layout)");
    expect(eventText(x).detail).toContain("Not marked as saved");
    expect(eventText({ ...x, stampUndone: true }).detail).toContain("its automatic marking was undone");
    expect(eventText({ ...x, saved: "automatically", savedAt: at }).detail).toContain("Marked as saved automatically");
    expect(eventText({ ...x, layout: "yosched", saved: "by-hand", savedAt: at }).title).toContain("YoSched's layout");
  });
  it("a marking as saved: automatic, by hand, or unknown once undone", () => {
    const s: TimelineEvent = { kind: "saved", id: "s", at, by: "Ann", fileName: "MD merged.xlsx", undo: "none", undoneAt: null, agreed: 4, skipped: 1, automatic: true };
    expect(eventText(s).title).toBe("Saved file imported: export marked as saved automatically · Ann");
    expect(eventText(s).detail).toBe("MD merged.xlsx · 4 agreed, 1 skipped");
    expect(eventText({ ...s, automatic: false }).title).toBe("Export marked as saved · Ann");
    expect(eventText({ ...s, automatic: null, undo: "full", undoneAt: at }).title).toMatch(/^Export marked as saved · Ann · Undone /);
  });
  it("an older direct import", () => {
    expect(eventText({ kind: "apply", id: "a", at, by: "Ann", fileName: "MD.xlsx", undo: "none", undoneAt: null, changed: 1 })).toEqual({ title: "Imported straight into the schedule · Ann", detail: "MD.xlsx · 1 cell changed this month" });
  });
});

describe("wiring", () => {
  it("a late reply for another file or month, or after close, is dropped", () => {
    expect(dialogSrc).toContain("if (!mounted.current || my !== seq.current) return;");
    expect(dialogSrc).toContain("b.month === m");
    expect(dialogSrc).toMatch(/return \(\) => \{ mounted\.current = false; seq\.current\+\+; \}/);
  });
  it("grid keys stay out: the dialog is a grid modal and carries the keys-off mark", () => {
    expect(dialogSrc).toContain("data-grid-keys-off");
    expect(grid).toContain("showTimeline: timelineAt !== null });");
    const none = { showVersions: false, showAlerts: false, showHelp: false, showExport: false, showMerge: false, showIoMenu: false, showFilePanel: false, showConfirm: false, showPairings: false, showMergeHistory: false, showFmMore: false, showConnector: false };
    expect(gridModalOpen({ ...none, showTimeline: true })).toBe(true);
  });
  it("the FC bar's More ▾ opens it on the month on screen", () => {
    expect(src("fm-more-menu.tsx")).toMatch(/data-fm-timeline[^\n]*onClick=\{pick\(p\.onTimeline\)\}>Timeline…<\/button>/);
    expect(grid).toContain("setTimelineAt({ fileId: (withCell ?? imps[0])?.fileId ?? null, month: viewKey });");
  });
  it("the Import dialog's More ▾ opens it on its file; Escape then closes only the timeline", () => {
    expect(importSrc).toContain('{ key: "timeline", data: "data-merge-timeline-open", label: "Timeline…"');
    expect(importSrc).toContain("setTimelineAt({ fileId: fileId || null, month });");
    expect(importSrc).toContain("useEscape(() => { if (!pairingsOpen && !historyOpen && !timelineAt && !moreOpen && !discOpen) close(); });");
  });
});
