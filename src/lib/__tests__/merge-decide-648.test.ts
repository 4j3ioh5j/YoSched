import { describe, it, expect, beforeEach, vi } from "vitest";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";

// Card #648 slice 3: approving or rejecting file changes stored on the schedule. The merge lock
// order first (days, then the file rows of this file and every competing file, then the imports);
// the import must be open AND current; each cell must still be pending at the revision the page
// showed and the live cell at the version it showed; each proposal is classed again against the
// live cell (YoSched already has it → agreed, nothing written); a reject writes no cell; files that
// disagree need the panel's choice bound to exactly the competitors shown; warnings as Apply.

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  log: [] as string[],
  runs: [] as Row[],
  runCells: [] as Row[],
  imports: [] as Row[],
  cells: [] as Row[],
  live: [] as Row[],
  baselines: [] as Row[],
  warnings: new Map<string, unknown[]>(),
  assignments: [] as Row[],
}));

vi.mock("../pay-periods-server", () => ({ getPayPeriods: async () => [] }));
vi.mock("../versions-db", () => ({ saveBackupVersions: async () => { h.log.push("backup"); } }));
vi.mock("../day-cap-db", async (orig) => ({
  ...(await orig<typeof import("../day-cap-db")>()),
  lockDayCaps: async (_tx: unknown, dates: string[]) => { h.log.push(`lock:${dates[0]}..${dates[dates.length - 1]}`); },
}));
vi.mock("../merge-rejections", () => ({
  lockMergeFiles: async (_tx: unknown, ids: string[]) => { h.log.push(`lockfiles:${[...new Set(ids)].sort().join(",")}`); },
  rejectCells: async (_tx: unknown, fileId: string, runId: string, items: { staffId: string; date: string; proposalKey: string; yoschedValue: string | null }[]) => {
    for (const i of items) h.log.push(`reject:${fileId}:${i.staffId}|${i.date}:${i.proposalKey}:${i.yoschedValue}:${runId}`);
  },
  clearRejections: async (_tx: unknown, fileId: string, runId: string, cells: { staffId: string; date: string }[]) => {
    for (const c of cells) h.log.push(`clear:${fileId}:${c.staffId}|${c.date}:${runId}`);
    return 0;
  },
}));
vi.mock("../merge-review-run", async (orig) => ({
  ...(await orig<typeof import("../merge-review-run")>()),
  loadMergeData: async () => {
    h.log.push("read");
    return { file: { id: "f1", name: "Shared" }, baselines: h.baselines.map((b) => ({ ...b })), cells: h.live.map((c) => ({ ...c })) };
  },
  checkRows: (_snap: unknown, rows: { staffId: string; date: string; class: string; file: unknown }[]) => {
    h.log.push(`check:${rows.map((r) => `${r.staffId}|${r.date}:${r.class}`).join(",")}`);
    return h.warnings;
  },
}));

const sameCell = (c: Row, w: { staffId: string; date: Date }) => c.staffId === w.staffId && (c.date as Date).getTime() === w.date.getTime();
vi.mock("../prisma", () => {
  const importOf = (id: string) => h.imports.find((i) => i.id === id);
  const fileOf = (i: Row) => ({ name: i.fileName === "B.xlsx" ? "B" : "Shared", importGeneration: i.fileGen ?? i.generation });
  const withImport = (c: Row) => { const i = importOf(c.importId as string)!; return { ...c, import: { ...i, file: fileOf(i) } }; };
  const matches = (c: Row, where: Row) => {
    if (where.id && typeof where.id === "object" && "in" in (where.id as Row) && !((where.id as { in: string[] }).in.includes(c.id as string))) return false;
    if (typeof where.id === "string" && where.id !== c.id) return false;
    if (typeof where.importId === "string" && where.importId !== c.importId) return false;
    if (where.importId && typeof where.importId === "object" && (where.importId as { not: string }).not === c.importId) return false;
    if (where.status && where.status !== c.status) return false;
    if (where.revision && where.revision !== c.revision) return false;
    if (where.decisionRunId !== undefined && where.decisionRunId !== c.decisionRunId) return false;
    if (Array.isArray(where.OR) && !(where.OR as { staffId: string; date: Date }[]).some((w) => sameCell(c, w))) return false;
    // Card #1034: a box (staff × date span).
    if (where.staffId && typeof where.staffId === "object" && !(where.staffId as { in: string[] }).in.includes(c.staffId as string)) return false;
    if (where.date && typeof where.date === "object" && "gte" in (where.date as object)) {
      const r = where.date as { gte: Date; lte: Date };
      if ((c.date as Date) < r.gte || (c.date as Date) > r.lte) return false;
    }
    return true;
  };
  const tx = {
    $queryRaw: async (s: TemplateStringsArray, id: string) => {
      if (s.join("?").includes("merge_imports")) h.log.push(`lockimport:${id}`);
      return [];
    },
    mergeRun: {
      findUnique: async (a: { where: { applyKey: string } }) => {
        const r = h.runs.find((x) => x.applyKey === a.where.applyKey);
        return r ? { id: r.id, fileId: r.fileId, cells: h.runCells.filter((c) => c.runId === r.id) } : null;
      },
      create: async (a: { data: Row }) => { h.log.push(`run:${a.data.direction}`); const r = { id: `run${h.runs.length + 1}`, ...a.data }; h.runs.push(r); return { id: r.id }; },
      deleteMany: async () => ({ count: 0 }),
    },
    mergeRunCell: { createMany: async (a: { data: Row[] }) => { h.runCells.push(...a.data); return { count: a.data.length }; } },
    mergeRunBaseline: { createMany: async (a: { data: Row[] }) => { h.log.push(`journal:${a.data.length}`); return { count: a.data.length }; } },
    mergeBaseline: {
      findMany: async () => [],
      deleteMany: async () => ({ count: 0 }),
      createMany: async (a: { data: Row[] }) => { for (const b of a.data) h.log.push(`baseline:${b.staffId}|${(b.date as Date).toISOString().slice(0, 10)}=${b.value}`); return { count: a.data.length }; },
    },
    mergeFile: { update: async () => ({}) },
    mergeImport: {
      findUnique: async (a: { where: { id: string } }) => { const i = importOf(a.where.id); return i ? { ...i, file: fileOf(i) } : null; },
      update: async (a: { where: { id: string }; data: Row }) => { h.log.push(`close:${a.where.id}:${a.data.closedByRunId}`); Object.assign(importOf(a.where.id)!, a.data); return {}; },
    },
    mergePendingCell: {
      findMany: async (a: { where: Row }) => h.cells.filter((c) => matches(c, a.where) && (!(a.where.import as Row | undefined)?.closedAt || importOf(c.importId as string)!.closedAt === null)).map(withImport),
      updateMany: async (a: { where: Row; data: Row }) => {
        const hit = h.cells.filter((c) => matches(c, a.where));
        for (const c of hit) { Object.assign(c, a.data); h.log.push(`flip:${c.id}:${a.data.status}`); }
        return { count: hit.length };
      },
      count: async (a: { where: Row }) => h.cells.filter((c) => matches(c, a.where)).length,
    },
    assignment: {
      deleteMany: async (a: { where: Row }) => { h.log.push(`delete:${a.where.staffId}`); return { count: 1 }; },
      upsert: async (a: { create: Row }) => { h.log.push(`write:${a.create.staffId}=${a.create.shiftTypeId}`); const r = { ...a.create, isLocked: false, autoMonth: null, autoShiftTypeId: null, notes: null, updatedAt: new Date("2026-12-02T00:00:00.000Z") }; h.assignments.push(r); return r; },
    },
  };
  return { prisma: { ...tx, $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) } };
});

import { decidePending, type DecideArgs } from "../merge-decide";

const D = (s: string) => new Date(`${s}T00:00:00Z`);
const V = "2026-11-30T10:00:00.000Z";
const cell = (id: string, staffId: string, date: string, over: Row = {}): Row => ({
  id, importId: "imp1", staffId, date: D(date), class: "file-only", proposal: { kind: "shift", id: "or" }, proposalKey: "shift:or",
  baselineKnown: true, baseline: "call", yoschedAtStage: "call", yoschedVersion: V, dedIds: [], status: "pending", revision: `r-${id}`, decisionRunId: null, ...over,
});
const liveCell = (staffId: string, date: string, shiftTypeId: string, updatedAt = V): Row => ({
  id: `as-${staffId}`, staffId, date: D(date), shiftTypeId, isLocked: false, source: "manual", autoMonth: null, autoShiftTypeId: null, notes: null, updatedBy: null, updatedAt: new Date(updatedAt),
});
const args = (over: Partial<DecideArgs> = {}): DecideArgs => ({
  importId: "imp1", decisions: [{ cellId: "c1", revision: "r-c1", action: "approve", version: V }], seenWarnings: [], applyKey: "k1",
  user: { id: "u1", name: "The owner" }, settings: MERGE_SETTINGS_DEFAULTS, ...over,
});

beforeEach(() => {
  h.log = []; h.runs = []; h.runCells = []; h.assignments = []; h.warnings = new Map(); h.baselines = [];
  h.imports = [
    { id: "imp1", fileId: "f1", fileName: "MD.xlsx", fileHash: "h", generation: 4, closedAt: null, closedByRunId: null, rangeStart: D("2026-12-01"), rangeEnd: D("2026-12-31") },
    { id: "imp2", fileId: "f2", fileName: "B.xlsx", fileHash: "h2", generation: 1, closedAt: null, closedByRunId: null, rangeStart: D("2026-12-01"), rangeEnd: D("2026-12-31") },
  ];
  h.cells = [cell("c1", "a", "2026-12-05"), cell("c2", "b", "2026-12-06")];
  h.live = [liveCell("a", "2026-12-05", "call"), liveCell("b", "2026-12-06", "call")];
  h.baselines = [{ staffId: "a", date: D("2026-12-05"), value: "call", revision: "old" }];
});

describe("decidePending", () => {
  it("approve: locks days, the file, the import; writes the file's value; moves the agreed value; flips the cell; the import stays open while others wait", async () => {
    const r = await decidePending(args());
    expect(r).toMatchObject({ ok: true, replay: false, runId: "run1", cells: [{ staffId: "a", date: "2026-12-05" }] });
    expect(h.log.slice(0, 3)).toEqual(["lock:2026-12-01..2027-01-31", "lockfiles:f1", "lockimport:imp1"]);
    expect(h.log).toContain("write:a=or");
    expect(h.log).toContain("baseline:a|2026-12-05=or");
    expect(h.log).toContain("clear:f1:a|2026-12-05:run1");
    expect(h.log).toContain("flip:c1:approved");
    expect(h.cells[0]).toMatchObject({ status: "approved", decisionRunId: "run1" });
    expect(h.cells[0].revision).not.toBe("r-c1");
    expect(h.log.some((l) => l.startsWith("close:"))).toBe(false);
    expect(h.runs[0]).toMatchObject({ direction: "decide", fileId: "f1", applyKey: "k1" });
  });

  it("the last pending cell decided closes the import, carrying the run", async () => {
    h.cells = [h.cells[0]];
    await decidePending(args());
    expect(h.log).toContain("close:imp1:run1");
  });

  it("reject: no schedule write; the rejection is remembered with YoSched's value; the agreed value stays", async () => {
    const r = await decidePending(args({ decisions: [{ cellId: "c1", revision: "r-c1", action: "reject", version: V }] }));
    expect(r).toMatchObject({ ok: true, cells: [] });
    expect(h.log).toContain("reject:f1:a|2026-12-05:shift:or:call:run1");
    expect(h.log.some((l) => l.startsWith("write:") || l.startsWith("delete:") || l.startsWith("baseline:"))).toBe(false);
    expect(h.cells[0]).toMatchObject({ status: "rejected", decisionRunId: "run1" });
  });

  it("an import replaced by a newer upload (closed, or not the current generation) → 409, nothing written", async () => {
    h.imports[0].closedAt = new Date();
    expect(await decidePending(args())).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("replaced by a newer one") });
    h.imports[0].closedAt = null;
    h.imports[0].fileGen = 5;
    expect(await decidePending(args({ applyKey: "k2" }))).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("replaced by a newer one") });
    expect(h.runs).toEqual([]);
    expect(h.log.some((l) => l.startsWith("write:") || l.startsWith("flip:"))).toBe(false);
  });

  it("a cell decided since, or shown at another revision → 409 with its id, nothing written", async () => {
    h.cells[0].status = "rejected";
    expect(await decidePending(args())).toMatchObject({ ok: false, status: 409, decided: ["c1"] });
    h.cells[0].status = "pending";
    expect(await decidePending(args({ applyKey: "k2", decisions: [{ cellId: "c1", revision: "r-old", action: "approve", version: V }] }))).toMatchObject({ ok: false, status: 409, decided: ["c1"] });
    expect(await decidePending(args({ applyKey: "k3", decisions: [{ cellId: "c9", revision: "r-c9", action: "approve", version: V }] }))).toMatchObject({ ok: false, status: 409, decided: ["c9"] });
    expect(h.runs).toEqual([]);
  });

  it("the live cell changed since the page read it → 409 with each cell's live value and version", async () => {
    h.live[0] = liveCell("a", "2026-12-05", "x", "2026-12-01T09:00:00.000Z");
    const r = await decidePending(args());
    expect(r).toMatchObject({ ok: false, status: 409, staleCells: [{ cellId: "c1", now: "x", version: "2026-12-01T09:00:00.000Z" }] });
    expect(h.runs).toEqual([]);
  });

  it("YoSched already has the file's value: closed as agreed, the agreed value moves, nothing written to the schedule", async () => {
    h.live[0] = liveCell("a", "2026-12-05", "or");
    const r = await decidePending(args());
    expect(r).toMatchObject({ ok: true, cells: [], alreadyMatched: 1 });
    expect(h.log.some((l) => l.startsWith("write:"))).toBe(false);
    expect(h.log).toContain("baseline:a|2026-12-05=or");
    expect(h.cells[0]).toMatchObject({ status: "agreed" });
  });

  it("approving what YoSched has by now is agreed even at a newer version (another upload's approval wrote it); a reject there still checks the version", async () => {
    h.live[0] = liveCell("a", "2026-12-05", "or", "2026-12-02T08:00:00.000Z");
    expect(await decidePending(args())).toMatchObject({ ok: true, alreadyMatched: 1 });
    h.cells[1] = cell("c2", "b", "2026-12-06");
    h.live[1] = liveCell("b", "2026-12-06", "x", "2026-12-02T08:00:00.000Z");
    expect(await decidePending(args({ applyKey: "k2", decisions: [{ cellId: "c2", revision: "r-c2", action: "reject", version: V }] }))).toMatchObject({ ok: false, status: 409, staleCells: [{ cellId: "c2" }] });
  });

  it("both sides changed since they last agreed (classed NOW, whatever the upload said): approve needs that cell's explicit choice, bound by its version (review #3841)", async () => {
    // Staged as file-only (YoSched "call" = agreed "call"), then YoSched was changed to "x" by hand.
    const V2 = "2026-12-01T09:00:00.000Z";
    h.live = [liveCell("a", "2026-12-05", "x", V2), liveCell("b", "2026-12-06", "call")];
    const dec = [{ cellId: "c1", revision: "r-c1", action: "approve" as const, version: V2 }];
    const r = await decidePending(args({ decisions: dec }));
    expect(r).toMatchObject({ ok: false, status: 409, needChoice: ["c1"] });
    expect(h.log.some((l) => l.startsWith("write:") || l.startsWith("flip:") || l.startsWith("run:"))).toBe(false);
    // An acknowledgment for another cell does not cover it.
    expect(await decidePending(args({ decisions: dec, conflictAck: ["c2"], applyKey: "k2" }))).toMatchObject({ ok: false, status: 409, needChoice: ["c1"] });
    // A choice shown against an older value is stale (the version binds what the page showed).
    expect(await decidePending(args({ decisions: [{ ...dec[0], version: V }], conflictAck: ["c1"], applyKey: "k3" }))).toMatchObject({ ok: false, status: 409, staleCells: [{ cellId: "c1" }] });
    // The explicit choice of the file's value: written, class conflict in the checks.
    const ok = await decidePending(args({ decisions: dec, conflictAck: ["c1"], applyKey: "k4" }));
    expect(ok).toMatchObject({ ok: true, approved: 1 });
    expect(h.log).toContain("check:a|2026-12-05:conflict");
    expect(h.log).toContain("write:a=or");
  });
  it("a reject of a change that became a conflict needs no choice (it keeps YoSched's value)", async () => {
    const V2 = "2026-12-01T09:00:00.000Z";
    h.live = [liveCell("a", "2026-12-05", "x", V2)];
    const r = await decidePending(args({ decisions: [{ cellId: "c1", revision: "r-c1", action: "reject", version: V2 }] }));
    expect(r).toMatchObject({ ok: true, rejected: 1 });
    expect(h.log).toContain("reject:f1:a|2026-12-05:shift:or:x:run1");
  });
  it("a removal: the file says nothing there, so approving clears the cell", async () => {
    h.cells[0] = cell("c1", "a", "2026-12-05", { proposal: { kind: "none" }, proposalKey: "none" });
    await decidePending(args());
    expect(h.log).toContain("delete:a");
    expect(h.log).toContain("baseline:a|2026-12-05=null");
  });

  it("a file that disagrees with itself: plain approve → 400; an option places that value and leaves the agreed value", async () => {
    h.cells[0] = cell("c1", "a", "2026-12-05", { class: "in-file-conflict", proposal: { kind: "options", values: ["or", null] }, proposalKey: "options:-,or" });
    expect(await decidePending(args())).toMatchObject({ ok: false, status: 400 });
    const r = await decidePending(args({ applyKey: "k2", decisions: [{ cellId: "c1", revision: "r-c1", action: { option: 0 }, version: V }] }));
    expect(r).toMatchObject({ ok: true });
    expect(h.log).toContain("write:a=or");
    expect(h.log.some((l) => l.startsWith("baseline:"))).toBe(false);
    // An option a reject cannot carry, and an option on a plain change, are refused.
    h.cells[1] = cell("c2", "b", "2026-12-06");
    expect(await decidePending(args({ applyKey: "k3", decisions: [{ cellId: "c2", revision: "r-c2", action: { option: 0 }, version: V }] }))).toMatchObject({ ok: false, status: 400 });
  });

  it("files disagree: approve needs the panel's choice and exactly the competitors shown; a reject needs neither; the other file's cell is never touched", async () => {
    h.cells.push(cell("x1", "a", "2026-12-05", { importId: "imp2", proposal: { kind: "shift", id: "d" }, proposalKey: "shift:d", revision: "r-x1" }));
    const shown = [{ importId: "imp2", cellId: "x1", proposalKey: "shift:d", revision: "r-x1" }];
    const noAck = await decidePending(args());
    expect(noAck).toMatchObject({ ok: false, status: 409, competitors: shown });
    expect(h.log).toContain("lockfiles:f1,f2");
    expect(h.log.filter((l) => l.startsWith("lockimport:"))).toEqual(["lockimport:imp1", "lockimport:imp2"]);
    // B re-uploaded meanwhile: its proposal is X now.
    h.cells[2].proposalKey = "shift:x"; h.cells[2].revision = "r-x2";
    const old = await decidePending(args({ applyKey: "k2", choiceAck: true, competitors: shown }));
    expect(old).toMatchObject({ ok: false, status: 409, competitors: [{ importId: "imp2", cellId: "x1", proposalKey: "shift:x", revision: "r-x2" }] });
    const ok = await decidePending(args({ applyKey: "k3", choiceAck: true, competitors: [{ importId: "imp2", cellId: "x1", proposalKey: "shift:x", revision: "r-x2" }] }));
    expect(ok).toMatchObject({ ok: true });
    expect(h.cells[2]).toMatchObject({ status: "pending", revision: "r-x2" });
  });

  it("a blocking warning refuses; an unseen one → 409 with its id; seen → merges", async () => {
    h.warnings = new Map([["a|2026-12-05", [{ id: "w1", kind: "day-cap", blocking: false, message: "Too many" }]]]);
    expect(await decidePending(args())).toMatchObject({ ok: false, status: 409, unseen: ["w1"] });
    expect(h.runs).toEqual([]);
    expect(await decidePending(args({ applyKey: "k2", seenWarnings: ["w1"] }))).toMatchObject({ ok: true });
    h.warnings = new Map([["b|2026-12-06", [{ id: "w2", kind: "locked", blocking: true, message: "Locked." }]]]);
    // c2 is a first merge: the default settings ask there (card #1019), so the choice is given.
    expect(await decidePending(args({ applyKey: "k3", decisions: [{ cellId: "c2", revision: "r-c2", action: "approve", version: V }], conflictAck: ["c2"] }))).toMatchObject({ ok: false, status: 409, error: expect.stringContaining("Locked.") });
  });

  it("a reject is never refused by a warning (it changes no cell)", async () => {
    h.warnings = new Map([["a|2026-12-05", [{ id: "w1", kind: "locked", blocking: true, message: "Locked." }]]]);
    expect(await decidePending(args({ decisions: [{ cellId: "c1", revision: "r-c1", action: "reject", version: V }] }))).toMatchObject({ ok: true });
  });

  it("a retry with the same key returns the same run, without deciding twice", async () => {
    await decidePending(args());
    h.log = [];
    expect(await decidePending(args())).toMatchObject({ ok: true, replay: true, runId: "run1" });
    expect(h.log.some((l) => l.startsWith("write:") || l.startsWith("flip:"))).toBe(false);
  });

  it("a gone import → 404; the same cell twice → 400", async () => {
    expect(await decidePending(args({ importId: "nope" }))).toMatchObject({ ok: false, status: 404 });
    const twice = [{ cellId: "c1", revision: "r-c1", action: "approve" as const, version: V }, { cellId: "c1", revision: "r-c1", action: "reject" as const, version: V }];
    expect(await decidePending(args({ decisions: twice }))).toMatchObject({ ok: false, status: 400 });
  });
});
