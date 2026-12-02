import { describe, it, expect } from "vitest";
import { planFileDecisions, warningText, decidedText, fileKeysTarget, DECIDE_MAX } from "../file-change-decide";
import type { FileMark } from "../file-change-marks";

// Card #648 slice 3: what Approve / Reject on the grid's FL marks sends. A choice is never made for
// the user; one request per upload (at most DECIDE_MAX decisions each).

// Every proposal here is "N", last agreed "D"; the page shows "D" unless NOW says otherwise.
const cell = (id: string, importId: string, cls = "file-only", staffId = "a") => ({
  id, importId, staffId, date: "2026-12-05", class: cls, revision: `r-${id}`, version: "V",
  proposal: { kind: "shift", id: "N" }, baselineKnown: true, baseline: "D",
}) as unknown as FileMark["cells"][number];
const mark = (kind: FileMark["kind"], cells: FileMark["cells"]): FileMark => ({ kind, label: "", tip: "", cells, matchesNow: false, changedSince: false });
const marks = new Map<string, FileMark>([
  ["a:2026-12-05", mark("change", [cell("c1", "imp1")])],
  ["b:2026-12-05", mark("change", [cell("c2", "imp1", "file-only", "b"), cell("c3", "imp2", "file-only", "b")])],
  ["c:2026-12-05", mark("conflict", [{ ...cell("c4", "imp1", "in-file-conflict", "c"), proposal: { kind: "options", values: ["N", "M"] } } as FileMark["cells"][number]])],
  ["d:2026-12-05", mark("files-disagree", [cell("c5", "imp1", "file-only", "d"), cell("c6", "imp2", "file-only", "d")])],
  // Staged as file-only, but YoSched was changed to X since: both sides changed (review #3841).
  ["e:2026-12-05", mark("change", [cell("c7", "imp1", "file-only", "e")])],
  // Staged as a conflict, but YoSched is back at the agreed value: only the file changed now.
  ["f:2026-12-05", mark("change", [cell("c8", "imp1", "conflict", "f")])],
]);
const NOW: Record<string, string | null> = { e: "X" };
const nowOf = (staffId: string) => (staffId in NOW ? NOW[staffId] : "D");
const all = ["a", "b", "c", "d", "e", "f", "z"].map((s) => ({ staffId: s, date: "2026-12-05" }));

describe("planFileDecisions", () => {
  it("approve: plain changes only, classed against what the page shows now, grouped per upload; choices counted", () => {
    const p = planFileDecisions(marks, all, "approve", nowOf);
    expect(p.needChoice).toBe(3);
    expect(p.batches).toEqual([
      { importId: "imp1", decisions: [
        { cellId: "c1", revision: "r-c1", action: "approve", version: "V" },
        { cellId: "c2", revision: "r-c2", action: "approve", version: "V" },
        { cellId: "c8", revision: "r-c8", action: "approve", version: "V" },
      ] },
      { importId: "imp2", decisions: [{ cellId: "c3", revision: "r-c3", action: "approve", version: "V" }] },
    ]);
  });
  it("a change that became a conflict (YoSched changed since the upload) is never bulk-approved (review #3841)", () => {
    const one = [{ staffId: "e", date: "2026-12-05" }];
    expect(planFileDecisions(marks, one, "approve", nowOf)).toEqual({ batches: [], needChoice: 1 });
    // YoSched changed to the file's value: nothing to choose.
    expect(planFileDecisions(marks, one, "approve", () => "N").batches[0].decisions.map((d) => d.cellId)).toEqual(["c7"]);
    // No agreed value yet: no conflict to know of.
    const first = new Map([["e:2026-12-05", mark("change", [{ ...cell("c9", "imp1", "first-sync", "e"), baselineKnown: false, baseline: null } as FileMark["cells"][number]])]]);
    expect(planFileDecisions(first, one, "approve", nowOf).batches).toHaveLength(1);
  });
  it("splits an upload's decisions into requests of at most DECIDE_MAX (review #3841)", () => {
    const many = new Map<string, FileMark>();
    const cells = [];
    for (let i = 0; i < DECIDE_MAX + 1; i++) {
      const s = `s${i}`;
      many.set(`${s}:2026-12-05`, mark("change", [cell(`m${i}`, "imp1", "file-only", s)]));
      cells.push({ staffId: s, date: "2026-12-05" });
    }
    const p = planFileDecisions(many, cells, "approve", () => "D");
    expect(p.batches.map((b) => [b.importId, b.decisions.length])).toEqual([["imp1", DECIDE_MAX], ["imp1", 1]]);
    expect(DECIDE_MAX).toBe(500);
  });
  it("reject: everything but files that disagree with each other", () => {
    const p = planFileDecisions(marks, all, "reject", nowOf);
    expect(p.needChoice).toBe(1);
    expect(p.batches.flatMap((b) => b.decisions.map((d) => d.cellId))).toEqual(["c1", "c2", "c4", "c7", "c8", "c3"]);
  });
  it("no mark, no request; a cell listed twice counts once", () => {
    expect(planFileDecisions(marks, [{ staffId: "z", date: "2026-12-05" }], "approve", nowOf)).toEqual({ batches: [], needChoice: 0 });
    expect(planFileDecisions(marks, [all[0], all[0]], "approve", nowOf).batches[0].decisions).toHaveLength(1);
  });
  it("+ and ! act on file changes only when FL is on and a target cell has one; otherwise on requests, never both (review #3841)", () => {
    expect(fileKeysTarget(true, marks, [{ staffId: "a", date: "2026-12-05" }])).toBe(true);
    expect(fileKeysTarget(true, marks, [{ staffId: "z", date: "2026-12-05" }, { staffId: "a", date: "2026-12-05" }])).toBe(true);
    expect(fileKeysTarget(true, marks, [{ staffId: "z", date: "2026-12-05" }])).toBe(false);
    expect(fileKeysTarget(false, marks, [{ staffId: "a", date: "2026-12-05" }])).toBe(false);
    expect(fileKeysTarget(true, marks, [])).toBe(false);
  });
  it("texts", () => {
    expect(warningText("day-cap|a|2026-12-05|Too many on OR")).toBe("Too many on OR");
    expect(warningText("soft-1")).toBe("soft-1");
    expect(decidedText({ approved: 2, rejected: 1 }, 1)).toBe("2 file changes approved · 1 file change rejected · 1 needs a choice (click the mark)");
    expect(decidedText({}, 0)).toBe("No file change to decide in the selected cells.");
  });
});
