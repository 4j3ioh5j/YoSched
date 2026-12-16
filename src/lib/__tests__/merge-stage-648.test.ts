import { describe, it, expect, beforeEach, vi } from "vitest";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";
import type { DiffRow } from "../merge-file-diff";

// Card #648 slice 1: "Show on the schedule" stores a named file's differences as one import of
// pending cells and notes. The merge lock order first (days, then the file row, then its open
// import); the previous open import is closed and its undecided cells superseded; the file's import
// generation moves on; a blank file cell is a note, never a proposal; nothing on the schedule changes.

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  log: [] as string[], rows: [] as unknown[], file: null as unknown, datesSeen: ["2026-12-05"] as string[],
  open: [] as { id: string }[], imports: [] as Row[], cells: [] as Row[], notes: [] as Row[], generation: 3,
  live: new Map<string, unknown>(), importKey: "v2:k", rejectedEarlier: 0, firstArgs: [] as unknown[], firstRow: null as { date: Date; staffId: string } | null,
  shown: { listDiffs: [] as Row[], staffShown: [] as Row[], dedShown: [] as Row[] }, notImported: undefined as number | undefined,
  equal: [] as { staffId: string; date: string; shiftTypeId: string | null }[], baselines: [] as Row[], rejections: [] as Row[],
  commits: [] as Row[], runs: [] as Row[],
}));
vi.mock("../merge-file-read", async (orig) => ({ ...(await orig<typeof import("../merge-file-read")>()), readScheduleFile: async () => ({ ok: true, sheets: [] }) }));
vi.mock("../pay-periods-server", () => ({ getPayPeriods: async () => [] }));
vi.mock("../day-cap-db", async (orig) => ({
  ...(await orig<typeof import("../day-cap-db")>()),
  lockDayCaps: async (_tx: unknown, dates: string[]) => { h.log.push(`lock:${dates[0]}..${dates[dates.length - 1]}`); },
}));
vi.mock("../merge-review-run", async (orig) => ({
  ...(await orig<typeof import("../merge-review-run")>()),
  loadMergeData: async () => { h.log.push("read"); return { file: h.file, baselines: h.baselines, rejections: h.rejections }; },
  computeReview: () => ({ ok: true, review: { rejectedEarlier: h.rejectedEarlier }, rows: h.rows, picks: new Map(), warnings: new Map(), live: h.live, equal: h.equal, match: { datesSeen: h.datesSeen, notImported: h.notImported }, importKey: h.importKey, shown: h.shown }),
}));
// Card #993 P5-1: the commit is apply's own (tested there); here only when and with what it is called.
vi.mock("../merge-apply", async (orig) => ({
  ...(await orig<typeof import("../merge-apply")>()),
  commitMerge: async (_tx: unknown, k: Row) => { h.log.push("commit"); h.commits.push(k); h.runs.push({ applyKey: k.applyKey, counts: { agreed: (k.agreed as unknown[]).length } }); return { runId: "run1", fileId: (k.file as { id: string }).id }; },
}));
vi.mock("../prisma", () => {
  const tx = {
    $queryRaw: async (s: TemplateStringsArray, id: string) => {
      if (s.join("?").includes("merge_imports")) { h.log.push(`lockimport:${id}`); return h.open; }
      h.log.push(`lockfile:${id}`); return [];
    },
    mergeImport: {
      findUnique: async (a: { where: { stageKey: string } }) => {
        const i = h.imports.find((x) => x.stageKey === a.where.stageKey);
        return i ? { id: i.id, fileId: i.fileId, notImported: i.notImported, keptYosched: i.keptYosched, _count: (i._count as { cells: number; notes: number }) ?? { cells: 2, notes: 1 } } : null;
      },
      update: async (a: { where: { id: string }; data: Row }) => { h.log.push(`close:${a.where.id}`); return {}; },
      create: async (a: { data: Row }) => { h.log.push("import"); const i = { id: `imp${h.imports.length + 1}`, ...a.data }; h.imports.push(i); return { id: i.id }; },
      deleteMany: async () => { h.log.push("prune"); return { count: 0 }; },
    },
    mergePendingCell: {
      updateMany: async (a: { where: Row; data: Row }) => { h.log.push(`supersede:${a.where.importId}:${a.where.status}->${a.data.status}`); return { count: 1 }; },
      createMany: async (a: { data: Row[] }) => { h.log.push("cells"); h.cells.push(...a.data); return { count: a.data.length }; },
      findFirst: async (a: unknown) => { h.firstArgs.push(a); return h.firstRow; },
    },
    mergeRun: { findUnique: async (a: { where: { applyKey: string } }) => (h.runs.find((r) => r.applyKey === a.where.applyKey) as Row | undefined) ?? null },
    mergePendingNote: { createMany: async (a: { data: Row[] }) => { h.log.push("notes"); h.notes.push(...a.data); return { count: a.data.length }; } },
    mergeFile: {
      create: async (a: { data: Row }) => { h.log.push(`file:${a.data.name}`); return { id: "newfile" }; },
      update: async (a: { where: { id: string }; data: Row }) => { h.log.push(`generation:${a.where.id}`); h.generation++; return { importGeneration: h.generation }; },
    },
    assignment: new Proxy({}, { get: () => { throw new Error("staging must not touch the schedule"); } }),
  };
  return { prisma: { ...tx, $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) } };
});

import { stageMerge, NAME_FIRST, type StageArgs } from "../merge-stage";

const row = (staffId: string, date: string, over: Partial<DiffRow> = {}): DiffRow => ({ staffId, date, class: "file-only", yosched: null, file: { kind: "shift", shiftTypeId: "or" }, baseline: undefined, from: ["staff"], at: [], ...over } as DiffRow);
const args = (over: Partial<StageArgs> = {}): StageArgs => ({
  fileName: "MD.xlsx", bytes: new Uint8Array([1]), range: { start: "2026-12-01", end: "2026-12-31" }, fileId: "f1", settings: MERGE_SETTINGS_DEFAULTS,
  importKey: "v2:k", stageKey: "s1", newFileName: null, user: { id: "u1", name: "The owner" }, ...over,
});

beforeEach(() => {
  h.log = []; h.file = { id: "f1", name: "Shared" }; h.datesSeen = ["2026-12-05"]; h.open = []; h.imports = []; h.cells = []; h.notes = [];
  h.generation = 3; h.live = new Map(); h.importKey = "v2:k"; h.rejectedEarlier = 0; h.firstArgs = []; h.firstRow = null;
  h.shown = { listDiffs: [], staffShown: [], dedShown: [] }; h.notImported = undefined;
  h.equal = []; h.baselines = []; h.rejections = []; h.commits = []; h.runs = [];
  h.rows = [
    row("a", "2026-12-05", { class: "conflict", yosched: "call", baseline: "x", file: { kind: "shift", shiftTypeId: "or" }, dedIds: ["icu"] }),
    row("b", "2026-12-06", { class: "yosched-only", yosched: "call", baseline: null, file: { kind: "none" } }),
    row("c", "2026-12-07", { class: "in-file-conflict", file: null, fileOptions: [{ kind: "shift", shiftTypeId: "or" }, { kind: "none" }] }),
    row("d", "2026-12-08", { class: "file-blank", yosched: "call", file: null }),
  ];
  h.live = new Map([["a|2026-12-05", { updatedAt: new Date("2026-11-30T10:00:00.000Z") }]]);
});

describe("stageMerge", () => {
  it("card #993 P3c: stores and returns the cells not imported (Don't import), and a replay returns them", async () => {
    h.notImported = 4;
    expect(await stageMerge(args())).toMatchObject({ ok: true, replay: false, notImported: 4 });
    expect(h.imports[0]).toMatchObject({ stageKey: "s1", notImported: 4 });
    expect(await stageMerge(args())).toMatchObject({ ok: true, replay: true, notImported: 4 });
  });
  it("card #993 P3c: an upload whose only effect is skipped cells is stored closed and still says how many", async () => {
    h.rows = [];
    h.notImported = 2;
    expect(await stageMerge(args())).toMatchObject({ ok: true, importId: null, pending: 0, notes: 0, notImported: 2 });
    expect(h.imports[0]).toMatchObject({ closedAt: expect.any(Date), notImported: 2 });
  });
  it("card #1015: by default (Keep YoSched's) a change only YoSched made is not staged, but counted and stored for a replay", async () => {
    const r = await stageMerge(args());
    expect(r).toMatchObject({ ok: true, pending: 2, keptYosched: 1 });
    expect(h.cells.map((c) => c.staffId)).toEqual(["a", "c"]);
    expect(h.imports[0]).toMatchObject({ keptYosched: 1 });
    expect(await stageMerge(args())).toMatchObject({ ok: true, replay: true, keptYosched: 1 });
  });
  it("an unnamed file is told to name it; nothing is read or written", async () => {
    expect(await stageMerge(args({ fileId: null }))).toEqual({ ok: false, status: 400, error: NAME_FIRST });
    expect(h.log).toEqual([]);
  });

  it("locks days, then the file, then its open import; supersedes and closes it; moves the generation on; stages proposals and notes", async () => {
    h.open = [{ id: "old" }];
    h.shown = { listDiffs: [{ aggId: "other", date: "2026-12-05", onlyInFile: ["a"], onlyInYoSched: [], unknown: [], text: "AB" }], staffShown: [], dedShown: [] };
    // Card #1015: "Ask each time" stages the change only YoSched made (b); the default keeps it (tested below).
    const r = await stageMerge(args({ settings: { ...MERGE_SETTINGS_DEFAULTS, pickYoschedOnly: "ask" } }));
    expect(r).toEqual({ ok: true, replay: false, importId: "imp1", fileId: "f1", pending: 3, notes: 2, rejectedEarlier: 0, first: { date: "2026-12-05", staffId: "a" }, agreed: 0, keptYosched: 0 });
    expect(h.log).toEqual(["lock:2026-11-01..2027-02-28", "lockfile:f1", "read", "lockimport:f1", "supersede:old:pending->superseded", "close:old", "prune", "generation:f1", "import", "cells", "notes"]);
    expect(h.imports[0]).toMatchObject({ fileId: "f1", generation: 4, stageKey: "s1", importKey: "v2:k" });
    const byStaff = Object.fromEntries(h.cells.map((c) => [c.staffId as string, c]));
    expect(byStaff.a).toMatchObject({ proposalKey: "shift:or", proposal: { kind: "shift", id: "or" }, baselineKnown: true, baseline: "x", yoschedAtStage: "call", yoschedVersion: "2026-11-30T10:00:00.000Z", dedIds: ["icu"] });
    expect(byStaff.b).toMatchObject({ proposalKey: "none", baselineKnown: true, baseline: null, yoschedVersion: null });
    expect(byStaff.c).toMatchObject({ proposalKey: "options:-,or", baselineKnown: false });
    expect(byStaff.d).toBeUndefined(); // a blank file cell proposes nothing
    expect(new Set(h.cells.map((c) => c.revision)).size).toBe(3);
    expect(h.notes.map((n) => [n.kind, n.staffId ?? n.columnId])).toEqual([["blank", "d"], ["list", "other"]]);
  });

  it("the review key must be the one the page showed: 409, nothing written", async () => {
    h.importKey = "v2:other";
    expect(await stageMerge(args())).toMatchObject({ ok: false, status: 409 });
    expect(h.log).not.toContain("import");
    expect(h.log).not.toContain("lockimport:f1");
  });

  it("a forgotten file → 409; nothing compared → 400", async () => {
    h.file = null;
    expect(await stageMerge(args())).toMatchObject({ ok: false, status: 409 });
    h.file = { id: "f1", name: "Shared" };
    h.datesSeen = [];
    expect(await stageMerge(args())).toMatchObject({ ok: false, status: 400 });
  });

  it("a retry with the same stage key returns the same import, without a transaction", async () => {
    h.imports = [{ id: "imp9", fileId: "f1", stageKey: "s1" }];
    h.firstRow = { date: new Date("2026-12-06T00:00:00Z"), staffId: "b" };
    expect(await stageMerge(args())).toEqual({ ok: true, replay: true, importId: "imp9", fileId: "f1", pending: 2, notes: 1, rejectedEarlier: 0, first: { date: "2026-12-06", staffId: "b" }, agreed: 0, keptYosched: 0 });
    expect(h.log).toEqual([]);
    // Card #993 P3a: the replay's first change is its earliest cell still waiting (date, then person).
    expect(h.firstArgs).toEqual([{ where: { importId: "imp9", status: "pending" }, orderBy: [{ date: "asc" }, { staffId: "asc" }], select: { date: true, staffId: true } }]);
  });
  it("card #993 P3a: a replay whose cells were all decided since has no first change", async () => {
    h.imports = [{ id: "imp9", fileId: "f1", stageKey: "s1" }];
    expect(await stageMerge(args())).toMatchObject({ replay: true, first: null });
  });
  it("card #993 P3a: the first change is the earliest stored cell, then the lowest person id; a blank (a note) is never it", async () => {
    h.rows = [
      row("z", "2026-12-09"),
      row("q", "2026-12-04", { class: "file-blank", yosched: "call", file: null }),
      row("m", "2026-12-07"),
      row("c", "2026-12-07"),
    ];
    expect(await stageMerge(args())).toMatchObject({ ok: true, replay: false, first: { date: "2026-12-07", staffId: "c" } });
  });

  it("an upload that now agrees everywhere supersedes the open import, moves the generation on, and is stored closed with its key", async () => {
    h.open = [{ id: "old" }];
    h.rows = [];
    h.rejectedEarlier = 2;
    expect(await stageMerge(args())).toEqual({ ok: true, replay: false, importId: null, fileId: "f1", pending: 0, notes: 0, rejectedEarlier: 2, first: null, agreed: 0, keptYosched: 0 });
    expect(h.log).toContain("close:old");
    expect(h.log).toContain("generation:f1");
    expect(h.imports[0]).toMatchObject({ stageKey: "s1", generation: 4, closedAt: expect.any(Date) });
    expect(h.log).not.toContain("cells");
  });
  it("review #3822: stage empty, then a newer upload, then a retry of the empty one: the retry replays and supersedes nothing", async () => {
    h.rows = [];
    await stageMerge(args({ stageKey: "empty" }));
    h.rows = [row("a", "2026-12-05")];
    h.imports.forEach((i) => { i._count = { cells: 0, notes: 0 }; });
    const newer = await stageMerge(args({ stageKey: "newer" }));
    expect(newer).toMatchObject({ ok: true, importId: "imp2" });
    h.log = [];
    h.open = [{ id: "imp2" }];
    expect(await stageMerge(args({ stageKey: "empty" }))).toMatchObject({ ok: true, replay: true, importId: null });
    expect(h.log).toEqual([]);
  });

  it("a new file name creates the file identity in the same transaction", async () => {
    h.file = null;
    const r = await stageMerge(args({ fileId: null, newFileName: "Shared MD" }));
    expect(r).toMatchObject({ ok: true, fileId: "newfile" });
    expect(h.log).toContain("file:Shared MD");
  });
});

describe("card #993 P5-1: Show records what already agrees", () => {
  const eq = (staffId: string, date: string, shiftTypeId: string | null) => ({ staffId, date, shiftTypeId });
  const d = (s: string) => new Date(`${s}T00:00:00Z`);

  it("cells where both sides agree become the file's agreed values: one zero-write run in the same transaction, after staging", async () => {
    h.equal = [eq("e", "2026-12-10", "call"), eq("f", "2026-12-11", null), eq("g", "2026-12-12", "or")];
    h.baselines = [{ staffId: "g", date: d("2026-12-12"), value: "or", revision: "r0" }, { staffId: "f", date: d("2026-12-11"), value: "x", revision: "r1" }];
    const r = await stageMerge(args());
    expect(r).toMatchObject({ ok: true, replay: false, agreed: 2 });
    expect(h.log.slice(-3)).toEqual(["cells", "notes", "commit"]);
    expect(h.commits).toHaveLength(1);
    expect(h.commits[0]).toMatchObject({
      file: { id: "f1", name: "Shared" }, newFileName: null, label: "Shared", user: { id: "u1", name: "The owner" }, fileName: "MD.xlsx",
      range: { start: "2026-12-01", end: "2026-12-31" }, direction: "into-yosched", applyKey: "stage:s1", writes: [], seenWarnings: [], rejects: [],
      agreed: [{ staffId: "e", date: "2026-12-10", value: "call" }, { staffId: "f", date: "2026-12-11", value: null }],
      baselines: h.baselines, historyDays: MERGE_SETTINGS_DEFAULTS.historyDays,
    });
    expect(h.commits[0].fileHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("a re-Show of a file that already agrees writes no run", async () => {
    h.equal = [eq("g", "2026-12-12", "or")];
    h.baselines = [{ staffId: "g", date: d("2026-12-12"), value: "or", revision: "r0" }];
    expect(await stageMerge(args())).toMatchObject({ ok: true, agreed: 0 });
    expect(h.log).not.toContain("commit");
  });

  it("review #7168 W1: the same agreed value with an active rejection there still writes the run (it clears the rejection)", async () => {
    h.equal = [eq("g", "2026-12-12", "or")];
    h.baselines = [{ staffId: "g", date: d("2026-12-12"), value: "or", revision: "r0" }];
    h.rejections = [{ staffId: "g", date: d("2026-12-12"), proposalKey: "none" }];
    expect(await stageMerge(args())).toMatchObject({ ok: true, agreed: 1 });
    expect(h.commits[0]).toMatchObject({ agreed: [{ staffId: "g", date: "2026-12-12", value: "or" }] });
  });

  it("an upload with no differences still records the agreement (stored closed)", async () => {
    h.rows = [];
    h.equal = [eq("e", "2026-12-10", "call")];
    expect(await stageMerge(args())).toMatchObject({ ok: true, importId: null, pending: 0, agreed: 1 });
    expect(h.log).toContain("commit");
  });

  it("a retry with the same stage key returns the run's agreed count and records nothing again", async () => {
    h.equal = [eq("e", "2026-12-10", "call")];
    expect(await stageMerge(args())).toMatchObject({ replay: false, agreed: 1 });
    h.log = [];
    expect(await stageMerge(args())).toMatchObject({ replay: true, agreed: 1 });
    expect(h.log).toEqual([]);
    expect(h.commits).toHaveLength(1);
  });

  it("a replay of a Show that recorded nothing says 0", async () => {
    h.imports = [{ id: "imp9", fileId: "f1", stageKey: "s1" }];
    expect(await stageMerge(args())).toMatchObject({ replay: true, agreed: 0 });
  });

  it("a refused Show (the review key moved; the file was forgotten) records nothing", async () => {
    h.equal = [eq("e", "2026-12-10", "call")];
    h.importKey = "v2:other";
    expect(await stageMerge(args())).toMatchObject({ ok: false, status: 409 });
    h.importKey = "v2:k";
    h.file = null;
    expect(await stageMerge(args())).toMatchObject({ ok: false, status: 409 });
    expect(h.commits).toEqual([]);
  });

  it("a new file name: the agreement goes to the file created in this transaction", async () => {
    h.file = null;
    h.equal = [eq("e", "2026-12-10", "call")];
    expect(await stageMerge(args({ fileId: null, newFileName: "Shared MD" }))).toMatchObject({ ok: true, fileId: "newfile", agreed: 1 });
    expect(h.commits[0]).toMatchObject({ file: { id: "newfile", name: "Shared MD" }, newFileName: null, label: "Shared MD", baselines: [] });
  });
});
