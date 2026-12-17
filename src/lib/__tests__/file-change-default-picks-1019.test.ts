import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as decide from "../file-change-decide";
import { needsChoice, planFileDecisions } from "../file-change-decide";
import { fileChangeMarks, type PendingView } from "../file-change-marks";
import { listRows } from "../file-merge-list";
import { panelModel } from "../file-change-panel";
import { stagedMergeNote } from "../merge-skip";
import * as settings from "../merge-settings";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";

// Card #1019 (the owner chose option A): on the FM path, approving a change follows Settings › File import's
// four default picks, per kind of difference, classed against what the page shows NOW:
// Take the file's → approved plainly; Ask each time or Keep YoSched's → the cell's choice is needed.
// One rule (needsChoice) behind Approve, the bar's counts, the List's Conflicts filter and ✓ routing.
// A view from a server before this card (no `asks`) keeps that server's rules exactly.

type Asks = { yoschedOnly: boolean; fileOnly: boolean; conflict: boolean; firstSync: boolean };
const D = "2027-01-04";
const imports: PendingView["imports"] = [{ id: "imp1", fileId: "f1", fileLabel: "Shared", fileName: "Shared.xlsx", stagedAt: "2027-01-01T00:00:00.000Z", stagedBy: "The owner" }];
const base = { importId: "imp1", date: D, proposal: { kind: "shift", id: "d" } as const, proposalKey: "shift:d", dedIds: [], version: "V", changedSince: false };
// The page shows E for everyone. File D everywhere.
const fileOnly = { ...base, id: "c-fo", staffId: "fo", class: "file-only", baselineKnown: true, baseline: "e", yoschedAtStage: "e", revision: "r1", now: "e" };
const conflict = { ...base, id: "c-cf", staffId: "cf", class: "conflict", baselineKnown: true, baseline: "n", yoschedAtStage: "e", revision: "r2", now: "e" };
const firstSync = { ...base, id: "c-fs", staffId: "fs", class: "first-sync", baselineKnown: false, baseline: null, yoschedAtStage: "e", revision: "r3", now: "e" };
const yOnly = { ...base, id: "c-yo", staffId: "yo", class: "yosched-only", baselineKnown: true, baseline: "d", yoschedAtStage: "e", revision: "r4", now: "e" };
const cells = [fileOnly, conflict, firstSync, yOnly];
const view = (extra: Partial<PendingView> & { asks?: Asks } = {}): PendingView => ({ imports, cells, notes: [], truncated: false, ...extra } as PendingView);
const nowOf = () => "e";
const code = (id: string | null) => (id ? id.toUpperCase() : "blank");
const marksOf = (v: PendingView) => fileChangeMarks(v, code, nowOf);
const all = cells.map((c) => ({ staffId: c.staffId, date: D }));
const asks = (o: Partial<Asks>): Asks => ({ yoschedOnly: false, fileOnly: false, conflict: false, firstSync: false, ...o });
const approvedIds = (v: PendingView) => planFileDecisions(marksOf(v), all, "approve", nowOf).batches.flatMap((b) => b.decisions.map((d) => d.cellId)).sort();

describe("card #1019: asksFor (server)", () => {
  it("asks for a kind unless its pick is Take the file's (Keep YoSched's asks too: fail closed at decide)", () => {
    const asksFor = (settings as unknown as { asksFor: (s: typeof MERGE_SETTINGS_DEFAULTS) => Asks }).asksFor;
    expect(typeof asksFor).toBe("function");
    expect(asksFor({ ...MERGE_SETTINGS_DEFAULTS, pickYoschedOnly: "yosched", pickFileOnly: "file", pickConflict: "ask", pickFirstSync: "ask" }))
      .toEqual({ yoschedOnly: true, fileOnly: false, conflict: true, firstSync: true });
    expect(asksFor({ ...MERGE_SETTINGS_DEFAULTS, pickYoschedOnly: "file", pickFileOnly: "ask", pickConflict: "file", pickFirstSync: "file" }))
      .toEqual({ yoschedOnly: false, fileOnly: true, conflict: false, firstSync: false });
  });
});

describe("card #1019: classing against the page NOW", () => {
  const d = decide as unknown as { fileOnlyNow: (x: PendingView["cells"][number], now: string | null) => boolean; firstSyncNow: (x: PendingView["cells"][number], now: string | null) => boolean };
  it("fileOnlyNow: agreed value known, the page shows it, the file proposes another", () => {
    expect(d.fileOnlyNow(fileOnly, "e")).toBe(true);
    expect(d.fileOnlyNow(fileOnly, "d")).toBe(false); // already the file's
    expect(d.fileOnlyNow(fileOnly, "x")).toBe(false); // YoSched changed it too: a conflict
    expect(d.fileOnlyNow(firstSync, "e")).toBe(false);
    expect(d.fileOnlyNow({ ...fileOnly, proposal: { kind: "options", values: ["d", "e"] } } as never, "e")).toBe(false);
  });
  it("firstSyncNow: nothing agreed yet and the page shows something else than the file", () => {
    expect(d.firstSyncNow(firstSync, "e")).toBe(true);
    expect(d.firstSyncNow(firstSync, null)).toBe(true);
    expect(d.firstSyncNow(firstSync, "d")).toBe(false);
    expect(d.firstSyncNow(fileOnly, "e")).toBe(false);
    expect(d.firstSyncNow({ ...firstSync, proposal: { kind: "options", values: ["d", "e"] } } as never, "e")).toBe(false);
  });
});

describe("card #1019: approve follows the view's asks", () => {
  it("each kind asks only when its row asks; reject never asks", () => {
    const kinds: [keyof Asks, string][] = [["fileOnly", "fo"], ["conflict", "cf"], ["firstSync", "fs"], ["yoschedOnly", "yo"]];
    for (const [k, sid] of kinds) {
      for (const on of [true, false]) {
        const m = marksOf(view({ asks: asks({ [k]: on }) })).get(`${sid}:${D}`)!;
        expect(needsChoice(m, "e", "approve"), `${k} ${on}`).toBe(on);
        expect(needsChoice(m, "e", "reject")).toBe(false);
      }
    }
  });
  it("Approve all: only the kinds set to Take the file's go; the rest are counted as needing a choice", () => {
    const v = view({ asks: asks({ conflict: true, firstSync: true, yoschedOnly: true }) }); // staging: yosched|file|ask|ask
    expect(approvedIds(v)).toEqual(["c-fo"]);
    expect(planFileDecisions(marksOf(v), all, "approve", nowOf).needChoice).toBe(3);
    expect(approvedIds(view({ asks: asks({}) }))).toEqual(["c-cf", "c-fo", "c-fs", "c-yo"]);
  });
  it("a view from an older server (no asks) keeps its rules: conflicts and yosched-only ask, file-only and first merge do not", () => {
    expect(approvedIds(view())).toEqual(["c-fo", "c-fs"]);
    expect(approvedIds(view({ askYoschedOnly: false }))).toEqual(["c-fo", "c-fs", "c-yo"]);
  });
});

describe("card #1019: what the page says", () => {
  it("the List and the choice panel say why a first merge or a file-only change asks", () => {
    const v = view({ asks: asks({ fileOnly: true, firstSync: true }) });
    const rows = listRows({ marks: marksOf(v), year: 2027, month: 0, shownStaffIds: ["fo", "fs"], nowOf });
    const reason = (sid: string) => rows.find((r) => r.staffId === sid)!.reason;
    expect(reason("fs")).toBe("Nothing agreed with the file yet");
    expect(reason("fo")).toBe("Changed in the file (Settings › File import ask)");
    const m = marksOf(v);
    expect(panelModel(m.get(`fs:${D}`)!, "e", code, () => "Shared").title).toBe("Nothing agreed with the file yet");
    // Take the file's sends the cell's choice, whatever the kind.
    const take = panelModel(m.get(`fo:${D}`)!, "e", code, () => "Shared").actions.find((a) => a.id.startsWith("take:"))!;
    expect(take.batches[0].conflictAck).toEqual(["c-fo"]);
  });
  it("the Show's note counts every cell kept as YoSched has it, whichever row kept it", () => {
    expect(stagedMergeNote({ pending: 2, notes: 0, keptYosched: 3 })).toBe("3 cells were kept as YoSched has them (Settings › File import)");
    expect(stagedMergeNote({ pending: 0, notes: 0, keptYosched: 1 })).toBe("Nothing to show from the file. 1 cell was kept as YoSched has it (Settings › File import)");
  });
});

describe("card #1019: Settings › File import says what the four rows do", () => {
  it("the help under the rows names Show, Approve and the cell-by-cell choice", () => {
    const src = readFileSync(join(__dirname, "../../app/settings/file-merge-section.tsx"), "utf8").replaceAll("&apos;", "'");
    expect(src).not.toContain("these only set what each one starts as");
    expect(src).toContain("Show on the schedule leaves out the differences set to Keep YoSched's. Approve takes the file's value where it is set to Take the file's, and asks you cell by cell where it is set to Ask each time. A file that disagrees with itself always asks.");
  });
});
