import { describe, it, expect } from "vitest";
import { panelModel, panelOpens } from "../file-change-panel";
import type { FileMark } from "../file-change-marks";
import type { Proposal } from "../merge-proposal";

// Card #648 slice 4: the conflict panel. It shows last agreed / YoSched now / each file's value and
// offers Keep YoSched's / Take the file's / each option. What each button sends is bound to exactly
// what the panel shows: the panel's choice of a value over a changed YoSched value (conflictAck),
// and, where files disagree, every other file's cell as shown (competitors, choiceAck). The other
// file's cell is never decided by a choice for this one.

const cell = (id: string, importId: string, proposal: Proposal, over: Partial<FileMark["cells"][number]> = {}) => ({
  id, importId, staffId: "a", date: "2026-12-05", class: "file-only", proposal,
  proposalKey: proposal.kind === "shift" ? `shift:${proposal.id}` : proposal.kind === "none" ? "none" : `options:${[...proposal.values].map((v) => v ?? "-").sort().join(",")}`,
  baselineKnown: true, baseline: "D", revision: `r-${id}`, version: "V", now: "D", ...over,
}) as unknown as FileMark["cells"][number];
const mark = (kind: FileMark["kind"], cells: FileMark["cells"]): FileMark => ({ kind, label: "", tip: "", cells, matchesNow: false, changedSince: false });
const code = (id: string | null) => (id === null ? "blank" : id);
const files: Record<string, string> = { imp1: "MD", imp2: "Nights" };
const fileOf = (importId: string) => files[importId];

describe("panelModel", () => {
  it("a change both sides made since they last agreed: three lines; keep rejects; take approves with the panel's choice", () => {
    const m = panelModel(mark("change", [cell("c1", "imp1", { kind: "shift", id: "N" }, { now: "X" })]), "X", code, fileOf);
    expect(m.title).toBe("YoSched and the file both changed here since they last agreed");
    expect(m.lines).toEqual([{ label: "Last agreed", value: "D" }, { label: "YoSched now", value: "X" }, { label: "MD", value: "N" }]);
    expect(m.actions.map((a) => [a.id, a.label])).toEqual([["keep", "Keep YoSched's (X)"], ["take:shift:N", "Take the file's (N)"]]);
    expect(m.actions[0].batches).toEqual([{ importId: "imp1", decisions: [{ cellId: "c1", revision: "r-c1", action: "reject", version: "V" }] }]);
    expect(m.actions[1].batches).toEqual([{ importId: "imp1", decisions: [{ cellId: "c1", revision: "r-c1", action: "approve", version: "V" }], conflictAck: ["c1"] }]);
  });
  it("a file that disagrees with itself: one button per value, sent as that value's place in the cell's own list", () => {
    const m = panelModel(mark("conflict", [cell("c1", "imp1", { kind: "options", values: ["N", null] })]), "D", code, fileOf);
    expect(m.title).toBe("The file disagrees with itself");
    expect(m.lines.at(-1)).toEqual({ label: "MD", value: "N or blank" });
    expect(m.actions.map((a) => a.label)).toEqual(["Keep YoSched's (D)", "Take N", "Take blank"]);
    expect(m.actions[2].batches[0].decisions[0].action).toEqual({ option: 1 });
  });
  it("files disagree: a take per file carries choiceAck and exactly the OTHER files' cells as shown; keep rejects every file", () => {
    const m = panelModel(mark("files-disagree", [cell("c1", "imp1", { kind: "shift", id: "N" }), cell("c2", "imp2", { kind: "none" })]), "D", code, fileOf);
    expect(m.title).toBe("Files disagree");
    expect(m.lines).toEqual([{ label: "Last agreed", value: "D" }, { label: "YoSched now", value: "D" }, { label: "MD", value: "N" }, { label: "Nights", value: "blank" }]);
    expect(m.actions.map((a) => a.label)).toEqual(["Keep YoSched's (D)", "Take MD's (N)", "Take Nights's (blank)"]);
    expect(m.actions[0].batches.map((b) => b.importId)).toEqual(["imp1", "imp2"]);
    expect(m.actions[1].batches).toEqual([{
      importId: "imp1", decisions: [{ cellId: "c1", revision: "r-c1", action: "approve", version: "V" }], conflictAck: ["c1"], choiceAck: true,
      competitors: [{ importId: "imp2", cellId: "c2", proposalKey: "none", revision: "r-c2" }],
    }]);
    // Never decides the other file's cell.
    expect(m.actions[1].batches.flatMap((b) => b.decisions.map((d) => d.cellId))).toEqual(["c1"]);
  });
  it("two files proposing the same value are one choice, sent per upload; no agreed value yet says so", () => {
    const m = panelModel(mark("change", [cell("c1", "imp1", { kind: "shift", id: "N" }, { baselineKnown: false, baseline: null }), cell("c2", "imp2", { kind: "shift", id: "N" }, { baselineKnown: false, baseline: null })]), "D", code, fileOf);
    expect(m.title).toBe("File change");
    expect(m.lines).toEqual([{ label: "Last agreed", value: "nothing yet" }, { label: "YoSched now", value: "D" }, { label: "MD, Nights", value: "N" }]);
    expect(m.actions[1].label).toBe("Take the file's (N)");
    expect(m.actions[1].batches.map((b) => b.importId)).toEqual(["imp1", "imp2"]);
  });
});

describe("panelModel: what it shows is what it acknowledges (review #3850)", () => {
  it("the cell changed after the page loaded (another tab): it shows the read's value and offers no choice until a reload", () => {
    // The page still shows D; the read behind the versions says X. Taking N must never be sent
    // with X's version and a choice the user made over D.
    const m = panelModel(mark("change", [cell("c1", "imp1", { kind: "shift", id: "N" }, { now: "X", version: "VX" })]), "D", code, fileOf);
    expect(m.actions).toEqual([]);
    expect(m.notice).toBe("This cell changed after the page was loaded (the page shows D; it is now X). Reload the page to decide here.");
    expect(m.lines[1]).toEqual({ label: "YoSched now", value: "X" });
  });
  it("in step: no notice, and YoSched now is the read's value", () => {
    const m = panelModel(mark("change", [cell("c1", "imp1", { kind: "shift", id: "N" }, { now: null })]), null, code, fileOf);
    expect(m.notice).toBeUndefined();
    expect(m.lines[1]).toEqual({ label: "YoSched now", value: "blank" });
    expect(m.actions.map((a) => a.id)).toEqual(["keep", "take:shift:N"]);
  });
});

describe("panelOpens", () => {
  it("only for editors, outside Live, with FL on, on a cell that has a mark", () => {
    const marks = new Map([["a:2026-12-05", mark("change", [cell("c1", "imp1", { kind: "shift", id: "N" })])]]);
    expect(panelOpens({ canEdit: true, liveMode: false, showFileChanges: true }, marks, "a:2026-12-05")).toBe(true);
    expect(panelOpens({ canEdit: false, liveMode: false, showFileChanges: true }, marks, "a:2026-12-05")).toBe(false);
    expect(panelOpens({ canEdit: true, liveMode: true, showFileChanges: true }, marks, "a:2026-12-05")).toBe(false);
    expect(panelOpens({ canEdit: true, liveMode: false, showFileChanges: false }, marks, "a:2026-12-05")).toBe(false);
    expect(panelOpens({ canEdit: true, liveMode: false, showFileChanges: true }, marks, "b:2026-12-05")).toBe(false);
  });
});
