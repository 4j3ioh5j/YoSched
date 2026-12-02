import { describe, it, expect } from "vitest";
import { fileChangeMarks, type PendingView } from "@/lib/file-change-marks";

// Card #648 slice 2: how a pending file change looks on a schedule cell. It is never drawn like a
// request: its own label ("→ N" / "→ blank"), a tooltip "Now D · File N · last agreed X", its own
// mark for a file that disagrees with itself, and one "files disagree" mark when two files propose
// different values for the same person and day.

const codes: Record<string, string> = { D: "D", N: "N", X: "X" };
const codeOf = (id: string) => codes[id] ?? "?";
const imp = (id: string, fileLabel: string) => ({ id, fileId: `f-${id}`, fileLabel, fileName: `${fileLabel}.xlsx`, stagedAt: "2026-12-01T10:00:00.000Z", stagedBy: "The owner" });
const pc = (o: Partial<PendingView["cells"][number]>): PendingView["cells"][number] => ({
  id: "c1", importId: "i1", staffId: "s1", date: "2026-12-05", class: "file-only", proposal: { kind: "shift", id: "N" }, proposalKey: "shift:N",
  baselineKnown: true, baseline: "D", yoschedAtStage: "D", dedIds: [], revision: "r1", now: "D", version: "v1", changedSince: false, ...o,
});
const view = (cells: PendingView["cells"], imports = [imp("i1", "MD file")]): PendingView => ({ imports, cells, notes: [], truncated: false });
const nowFrom = (m: Record<string, string | null>) => (staffId: string, date: string) => m[`${staffId}:${date}`] ?? null;

describe("fileChangeMarks", () => {
  it("a file change: '→ N', keyed like a grid cell, with Now · File · last agreed", () => {
    const m = fileChangeMarks(view([pc({})]), codeOf, nowFrom({ "s1:2026-12-05": "D" }));
    const k = m.get("s1:2026-12-05")!;
    expect(k).toMatchObject({ kind: "change", label: "→ N", matchesNow: false, changedSince: false });
    expect(k.tip).toContain("Now D · File N · last agreed D");
    expect(k.tip).toContain("MD file");
    expect(k.cells.map((c) => c.id)).toEqual(["c1"]);
  });
  it("a file that removes the cell says '→ blank'; nothing agreed yet and an agreed blank are told apart", () => {
    let k = fileChangeMarks(view([pc({ proposal: { kind: "none" }, proposalKey: "none", baselineKnown: false, baseline: null })]), codeOf, nowFrom({ "s1:2026-12-05": "D" })).get("s1:2026-12-05")!;
    expect(k.label).toBe("→ blank");
    expect(k.tip).toContain("Now D · File blank · last agreed: nothing yet");
    k = fileChangeMarks(view([pc({ baselineKnown: true, baseline: null })]), codeOf, nowFrom({})).get("s1:2026-12-05")!;
    expect(k.tip).toContain("Now blank · File N · last agreed blank");
  });
  it("'Now' is what the page shows, not what the server read (the grid may have changed since)", () => {
    const k = fileChangeMarks(view([pc({ now: "D" })]), codeOf, nowFrom({ "s1:2026-12-05": "N" })).get("s1:2026-12-05")!;
    expect(k.tip).toContain("Now N · File N");
    expect(k.matchesNow).toBe(true);
    expect(k.tip).toContain("YoSched already has this");
  });
  it("a cell YoSched changed since the upload says so", () => {
    const k = fileChangeMarks(view([pc({ changedSince: true, now: "X" })]), codeOf, nowFrom({ "s1:2026-12-05": "X" })).get("s1:2026-12-05")!;
    expect(k.changedSince).toBe(true);
    expect(k.tip).toContain("Changed in YoSched since the upload: now X");
  });
  it("a file that disagrees with itself gets its own mark listing each value", () => {
    const k = fileChangeMarks(view([pc({ class: "in-file-conflict", proposal: { kind: "options", values: ["D", null] }, proposalKey: "options:-,D" })]), codeOf, nowFrom({})).get("s1:2026-12-05")!;
    expect(k).toMatchObject({ kind: "conflict", label: "→ D/blank", matchesNow: false });
    expect(k.tip).toContain("The file disagrees with itself");
    expect(k.tip).toContain("File D or blank");
  });
  it("two files with the same proposal: one ordinary mark carrying both cells", () => {
    const m = fileChangeMarks(view([pc({}), pc({ id: "c2", importId: "i2", revision: "r2" })], [imp("i1", "A file"), imp("i2", "B file")]), codeOf, nowFrom({ "s1:2026-12-05": "D" }));
    const k = m.get("s1:2026-12-05")!;
    expect(k.kind).toBe("change");
    expect(k.cells.map((c) => c.id)).toEqual(["c1", "c2"]);
  });
  it("two files with different proposals: one 'files disagree' mark, in the files' order", () => {
    const m = fileChangeMarks(
      view([pc({ id: "c9", importId: "i9", proposal: { kind: "shift", id: "X" }, proposalKey: "shift:X" }), pc({})], [imp("i1", "A file"), imp("i9", "B file")]),
      codeOf, nowFrom({ "s1:2026-12-05": "D" }),
    );
    const k = m.get("s1:2026-12-05")!;
    expect(k).toMatchObject({ kind: "files-disagree", label: "→ 2 files", matchesNow: false });
    expect(k.cells.map((c) => c.id)).toEqual(["c1", "c9"]);
    expect(k.tip).toMatch(/Files disagree[\s\S]*A file: N[\s\S]*B file: X/);
  });
  it("cells of an import the view does not list are ignored", () => {
    expect(fileChangeMarks(view([pc({ importId: "gone" })]), codeOf, nowFrom({})).size).toBe(0);
  });
  it("an edit on the page after the read counts as changed since the upload (review #3829)", () => {
    const k = fileChangeMarks(view([pc({ now: "D", changedSince: false })]), codeOf, nowFrom({ "s1:2026-12-05": "X" })).get("s1:2026-12-05")!;
    expect(k.changedSince).toBe(true);
    expect(k.tip).toContain("Changed in YoSched since the upload: now X");
  });
});
