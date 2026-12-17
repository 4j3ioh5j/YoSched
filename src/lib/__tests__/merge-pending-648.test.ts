import { describe, it, expect, beforeEach } from "vitest";
import { loadPending, parsePendingRange, PENDING_CELLS_MAX, PENDING_SPAN_DAYS } from "@/lib/merge-pending";

// Card #648 slice 2: what the schedule shows of a file's differences. Only the CURRENT open import
// of each file counts (open, and its generation is the file's); only undecided cells; each with the
// LIVE cell value and version (decide checks against the version the page showed).

const D = (s: string) => new Date(`${s}T00:00:00Z`);
type Imp = { id: string; fileId: string; generation: number; closedAt: Date | null; file: { name: string; importGeneration: number } };
const h = {
  imports: [] as Imp[],
  cells: [] as Record<string, unknown>[],
  notes: [] as Record<string, unknown>[],
  live: [] as { staffId: string; date: Date; shiftTypeId: string; updatedAt: Date }[],
  baselines: [] as { fileId: string; staffId: string; date: Date; value: string | null }[],
  cellWhere: null as unknown,
  noteWhere: null as unknown,
  take: 0,
  liveCalls: 0,
};
const cell = (o: Partial<Record<string, unknown>>) => ({
  id: "c1", importId: "i1", staffId: "s1", date: D("2026-12-05"), class: "file-only", proposal: { kind: "shift", id: "N" }, proposalKey: "shift:N",
  baselineKnown: true, baseline: "D", yoschedAtStage: "D", yoschedVersion: "2026-12-01T10:00:00.000Z", dedIds: [], status: "pending", revision: "r1", ...o,
});
const client = {
  // Returns only the selected fields, as Prisma does (card #993 P3c: notImported must be selected).
  mergeImport: { findMany: async (a: { select: Record<string, unknown> }) => h.imports.filter((i) => i.closedAt === null).map((i) => Object.fromEntries(Object.entries({ ...i, fileName: "MD.xlsx", createdAt: new Date(7), userName: "The owner", notImported: 5 }).filter(([k]) => k in a.select))) },
  mergePendingCell: { findMany: async (a: { where: unknown; take: number }) => { h.cellWhere = a.where; h.take = a.take; return h.cells.slice(0, a.take); } },
  mergePendingNote: { findMany: async (a: { where: unknown; take: number }) => { h.noteWhere = a.where; return h.notes.slice(0, a.take); } },
  assignment: { findMany: async () => { h.liveCalls++; return h.live; } },
  mergeBaseline: { findMany: async (a: { where: { fileId: { in: string[] }; staffId: { in: string[] } } }) => h.baselines.filter((b) => a.where.fileId.in.includes(b.fileId) && a.where.staffId.in.includes(b.staffId)) },
};
const range = { start: "2026-12-01", end: "2026-12-31" };

beforeEach(() => {
  h.imports = [
    { id: "i1", fileId: "f1", generation: 3, closedAt: null, file: { name: "MD file", importGeneration: 3 } },
    // An import left open by an older generation is never current (a superseded upload).
    { id: "i0", fileId: "f2", generation: 1, closedAt: null, file: { name: "Other", importGeneration: 2 } },
    { id: "ix", fileId: "f3", generation: 1, closedAt: new Date(1), file: { name: "Closed", importGeneration: 1 } },
  ];
  h.cells = [cell({})];
  h.notes = [{ id: "n1", importId: "i1", kind: "blank", columnId: null, staffId: "s2", date: D("2026-12-06"), detail: { yosched: "D" } }];
  h.live = [{ staffId: "s1", date: D("2026-12-05"), shiftTypeId: "D", updatedAt: new Date("2026-12-01T10:00:00.000Z") }];
  h.liveCalls = 0;
  h.baselines = [{ fileId: "f1", staffId: "s1", date: D("2026-12-05"), value: "D" }];
});

describe("loadPending", () => {
  it("reads only the current open import of each file, undecided cells, in the range", async () => {
    const v = await loadPending(client as never, range);
    expect(v.imports.map((i) => i.id)).toEqual(["i1"]);
    expect(h.cellWhere).toEqual({ importId: { in: ["i1"] }, status: "pending", date: { gte: D("2026-12-01"), lte: D("2026-12-31") } });
    expect(h.noteWhere).toMatchObject({ importId: { in: ["i1"] }, date: { gte: D("2026-12-01"), lte: D("2026-12-31") } });
    expect(v.imports[0]).toMatchObject({ fileId: "f1", fileLabel: "MD file", fileName: "MD.xlsx", stagedBy: "The owner" });
  });
  it("card #993 P3c: each import says how many cells were not imported (Don't import)", async () => {
    const v = await loadPending(client as never, range);
    expect(v.imports[0].notImported).toBe(5);
  });
  it("gives each cell the LIVE value and version, and whether YoSched changed since the upload", async () => {
    let v = await loadPending(client as never, range);
    expect(v.cells[0]).toMatchObject({ id: "c1", staffId: "s1", date: "2026-12-05", now: "D", version: "2026-12-01T10:00:00.000Z", changedSince: false, revision: "r1", proposalKey: "shift:N" });
    h.live = [{ staffId: "s1", date: D("2026-12-05"), shiftTypeId: "X", updatedAt: new Date("2026-12-02T08:00:00.000Z") }];
    v = await loadPending(client as never, range);
    expect(v.cells[0]).toMatchObject({ now: "X", version: "2026-12-02T08:00:00.000Z", changedSince: true });
    h.live = []; // the cell was cleared since
    v = await loadPending(client as never, range);
    expect(v.cells[0]).toMatchObject({ now: null, version: null, changedSince: true });
  });
  it("card #1019 (review #7339 W): each cell carries the file's agreed value as it is NOW, not the upload's", async () => {
    expect((await loadPending(client as never, range)).cells[0]).toMatchObject({ baselineKnown: true, baseline: "D" });
    h.baselines = [{ fileId: "f1", staffId: "s1", date: D("2026-12-05"), value: null }]; // agreed: blank
    expect((await loadPending(client as never, range)).cells[0]).toMatchObject({ baselineKnown: true, baseline: null });
    h.baselines = [{ fileId: "f2", staffId: "s1", date: D("2026-12-05"), value: "D" }]; // another file's only
    expect((await loadPending(client as never, range)).cells[0]).toMatchObject({ baselineKnown: false, baseline: null });
  });
  it("a cell empty both at the upload and now is unchanged", async () => {
    h.cells = [cell({ yoschedAtStage: null, yoschedVersion: null })];
    h.live = [];
    expect((await loadPending(client as never, range)).cells[0]).toMatchObject({ now: null, version: null, changedSince: false });
  });
  it("nothing current: no cell, note or live read", async () => {
    h.imports = h.imports.filter((i) => i.id !== "i1");
    const v = await loadPending(client as never, range);
    expect(v).toEqual({ imports: [], cells: [], notes: [], truncated: false });
    expect(h.liveCalls).toBe(0);
  });
  it("is bounded: one more than the limit is read and reported as cut short", async () => {
    h.cells = Array.from({ length: PENDING_CELLS_MAX + 1 }, (_, i) => cell({ id: `c${i}`, staffId: `s${i}` }));
    const v = await loadPending(client as never, range);
    expect(h.take).toBe(PENDING_CELLS_MAX + 1);
    expect(v.cells).toHaveLength(PENDING_CELLS_MAX);
    expect(v.truncated).toBe(true);
  });
  it("imports are ordered by the file's name, then id (the order a 'files disagree' mark lists them)", async () => {
    h.imports = [
      { id: "i9", fileId: "f9", generation: 1, closedAt: null, file: { name: "B file", importGeneration: 1 } },
      { id: "i2", fileId: "f2", generation: 1, closedAt: null, file: { name: "A file", importGeneration: 1 } },
      { id: "i1", fileId: "f1", generation: 1, closedAt: null, file: { name: "A file", importGeneration: 1 } },
    ];
    expect((await loadPending(client as never, range)).imports.map((i) => i.id)).toEqual(["i1", "i2", "i9"]);
  });
});

describe("parsePendingRange", () => {
  it("takes two days in order within the span limit", () => {
    expect(parsePendingRange("2026-12-01", "2026-12-31")).toEqual({ ok: true, range });
    expect(parsePendingRange("2026-12-31", "2026-12-01").ok).toBe(false);
    expect(parsePendingRange("2026-12-01", null).ok).toBe(false);
    expect(parsePendingRange("2026-02-30", "2026-03-01").ok).toBe(false);
    expect(parsePendingRange("12/01/2026", "2026-12-31").ok).toBe(false);
    const end = new Date(Date.UTC(2026, 11, 1) + PENDING_SPAN_DAYS * 86_400_000).toISOString().slice(0, 10);
    expect(parsePendingRange("2026-12-01", end).ok).toBe(false);
  });
});
