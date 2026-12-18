import { describe, it, expect, beforeEach, vi } from "vitest";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";
import type { DiffRow } from "../merge-file-diff";

// Card #611 slice 5: applying a merge. Locks first, then a fresh comparison; every pick must
// still be there, carry the version shown and place the value shown; blocking or unseen warnings
// refuse; a backup version comes before the writes; the run records full before/after; a retry
// with the same key returns the same run.

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  datesSeen: ["2026-12-05"] as string[],
  log: [] as string[],
  rows: [] as unknown[],
  live: new Map<string, unknown>(),
  warnings: new Map<string, unknown[]>(),
  file: null as unknown,
  runs: [] as Row[],
  runCells: [] as Row[],
  rejections: [] as Row[],
  rejJournal: [] as Row[],
  assignments: [] as Row[],
  periods: [] as { startDate: Date; endDate: Date; targetHours: number }[],
  equal: [] as { staffId: string; date: string; shiftTypeId: string | null }[],
  baselines: [] as Row[],
  journal: [] as Row[],
}));

vi.mock("../merge-file-read", async (orig) => ({ ...(await orig<typeof import("../merge-file-read")>()), readScheduleFile: async () => ({ ok: true, sheets: [] }) }));
vi.mock("../pay-periods-server", () => ({ getPayPeriods: async () => { h.log.push("payPeriods"); return h.periods; } }));
vi.mock("../versions-db", () => ({ saveBackupVersions: async (_tx: unknown, months: { year: number; month: number }[]) => { h.log.push(`backup:${months.map((m) => `${m.year}-${m.month}`).join(",")}`); } }));
vi.mock("../day-cap-db", async (orig) => ({
  ...(await orig<typeof import("../day-cap-db")>()),
  lockDayCaps: async (_tx: unknown, dates: string[]) => { h.log.push(`lock:${dates[0]}..${dates[dates.length - 1]}:${dates.length}`); },
}));
vi.mock("../merge-review-run", async (orig) => ({
  ...(await orig<typeof import("../merge-review-run")>()),
  loadMergeData: async () => { h.log.push("read"); return { file: h.file, baselines: h.baselines.map((b) => ({ ...b })) }; },
  computeReview: () => ({ ok: true, review: {}, rows: h.rows, picks: new Map(), warnings: h.warnings, live: h.live, equal: h.equal, match: { datesSeen: h.datesSeen }, importKey: "staff:1;ded:" }),
}));
vi.mock("../prisma", () => {
  const tx = {
    $queryRaw: async (_s: TemplateStringsArray, id: string) => { h.log.push(`lockfile:${id}`); return []; },
    // Card #648: remembered rejections (cleared on cells that now agree).
    mergeRejection: {
      findMany: async () => h.rejections.map((r) => ({ ...r })),
      update: async (a: { where: { id: string }; data: Row }) => { h.log.push(`rejection:clear:${a.where.id}`); Object.assign(h.rejections.find((r) => r.id === a.where.id)!, a.data); return {}; },
    },
    mergeRunRejection: { createMany: async (a: { data: Row[] }) => { h.rejJournal.push(...a.data); return { count: a.data.length }; } },
    mergeRun: {
      findUnique: async (a: { where: { applyKey: string } }) => {
        const r = h.runs.find((x) => x.applyKey === a.where.applyKey);
        return r ? { id: r.id, cells: h.runCells.filter((c) => c.runId === r.id) } : null;
      },
      create: async (a: { data: Row }) => { h.log.push("run"); const r = { id: `run${h.runs.length + 1}`, ...a.data }; h.runs.push(r); return { id: r.id }; },
      deleteMany: async () => { h.log.push("prune"); return { count: 0 }; },
    },
    mergeRunCell: { createMany: async (a: { data: Row[] }) => { h.log.push("cells"); h.runCells.push(...a.data); return { count: a.data.length }; } },
    mergeFile: {
      create: async (a: { data: Row }) => { h.log.push(`file:${a.data.name}`); return { id: "newfile" }; },
      update: async (a: { where: { id: string } }) => { h.log.push(`touch:${a.where.id}`); return {}; },
    },
    mergeBaseline: {
      // Card #1034: the old agreed values are read by box (staff × date span), then deleted by id.
      findMany: async (a: { where: { staffId: { in: string[] }; date: { gte: Date; lte: Date } } }) =>
        h.baselines.map((b, i): Row => ({ ...b, id: `b${i}` })).filter((b) => a.where.staffId.in.includes(b.staffId as string) && (b.date as Date) >= a.where.date.gte && (b.date as Date) <= a.where.date.lte),
      deleteMany: async () => { h.log.push("baselines:clear"); return { count: 0 }; },
      createMany: async (a: { data: Row[] }) => { h.log.push("baselines:write"); h.baselines = a.data; return { count: a.data.length }; },
    },
    mergeRunBaseline: { createMany: async (a: { data: Row[] }) => { h.log.push("journal"); h.journal = a.data; return { count: a.data.length }; } },
    assignment: {
      upsert: async (a: { where: { staffId_date: { staffId: string; date: Date } }; update: Row; create: Row }) => {
        h.log.push(`upsert:${a.where.staffId_date.staffId}`);
        const row = { id: "x", ...a.create, ...a.update, isLocked: false, autoMonth: null, autoShiftTypeId: a.update.autoShiftTypeId ?? null, notes: null, updatedAt: new Date(9) };
        h.assignments.push(row);
        return row;
      },
      deleteMany: async (a: { where: Row }) => { h.log.push(`delete:${a.where.staffId}:locked=${a.where.isLocked}`); return { count: 1 }; },
    },
  };
  return { prisma: { ...tx, $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) } };
});

import { applyMerge, monthDays, type ApplyArgs } from "../merge-apply";

const row = (staffId: string, date: string, over: Partial<DiffRow> = {}): DiffRow => ({ staffId, date, class: "file-only", yosched: null, file: { kind: "shift", shiftTypeId: "or" }, baseline: null, from: "staff", at: [], ...over } as DiffRow);
const liveCell = (shiftTypeId: string, updatedAt: number, over: Row = {}) => ({ id: "c", staffId: "a", date: new Date("2026-12-05T00:00:00Z"), shiftTypeId, isLocked: false, source: "manual", autoMonth: null, autoShiftTypeId: null, notes: "keep", updatedBy: "u0", updatedAt: new Date(updatedAt), ...over });
const args = (over: Partial<ApplyArgs> = {}): ApplyArgs => ({
  fileName: "MD.xlsx", bytes: new Uint8Array([1]), range: { start: "2026-12-01", end: "2026-12-31" }, fileId: null, settings: MERGE_SETTINGS_DEFAULTS,
  picks: { "a|2026-12-05": "file" }, versions: { "a|2026-12-05": null }, expect: { "a|2026-12-05": "or" }, seenWarnings: [],
  applyKey: "k1", newFileName: null, importKey: "staff:1;ded:", user: { id: "u1", name: "The owner" }, ...over,
});

beforeEach(() => {
  h.datesSeen = ["2026-12-05"];
  h.rejections = [];
  h.rejJournal = [];
  h.log = []; h.rows = [row("a", "2026-12-05")]; h.live = new Map(); h.warnings = new Map(); h.file = null;
  h.runs = []; h.runCells = []; h.assignments = []; h.periods = []; h.equal = []; h.baselines = []; h.journal = [];
});

describe("monthDays", () => {
  it("covers every day of every month the span touches", () => {
    const m = monthDays("2026-11-30", "2027-01-01");
    expect(m.months).toEqual([{ year: 2026, month: 10 }, { year: 2026, month: 11 }, { year: 2027, month: 0 }]);
    expect(m.dates[0]).toBe("2026-11-01");
    expect(m.dates[m.dates.length - 1]).toBe("2027-01-31");
    expect(m.dates).toHaveLength(30 + 31 + 31);
  });
});

describe("applyMerge", () => {
  it("locks whole months first, then reads, then backs up, then writes, then records the run", async () => {
    const r = await applyMerge(args());
    expect(r).toMatchObject({ ok: true, replay: false });
    expect(h.log).toEqual(["payPeriods", "lock:2026-11-01..2027-02-28:120", "read", "backup:2026-11", "upsert:a", "run", "cells", "prune"]);
    expect(h.assignments[0]).toMatchObject({ shiftTypeId: "or", source: "imported", updatedBy: "u1" });
  });
  it("records the full cell before and after (notes and provenance included)", async () => {
    h.live = new Map([["a|2026-12-05", liveCell("call", 5, { source: "auto" })]]);
    h.rows = [row("a", "2026-12-05", { yosched: "call", class: "conflict" })];
    await applyMerge(args({ versions: { "a|2026-12-05": new Date(5).toISOString() } }));
    expect(h.runCells[0].before).toMatchObject({ shiftTypeId: "call", source: "auto", notes: "keep", updatedBy: "u0", updatedAt: new Date(5).toISOString() });
    expect(h.runCells[0].after).toMatchObject({ shiftTypeId: "or", source: "imported", updatedAt: new Date(9).toISOString() });
    expect(h.assignments[0].autoShiftTypeId).toBe("call"); // the auto baseline is kept, as every writer does
  });
  it("a cell changed since the review → 409, nothing written", async () => {
    h.live = new Map([["a|2026-12-05", liveCell("call", 7)]]);
    const r = await applyMerge(args({ versions: { "a|2026-12-05": new Date(5).toISOString() } }));
    expect(r).toMatchObject({ ok: false, status: 409, stale: ["a|2026-12-05"] });
    expect(h.log).not.toContain("backup:2026-11");
    expect(h.log.some((l) => l.startsWith("upsert") || l.startsWith("delete"))).toBe(false);
  });
  it("a pick with no version shown → 400 (never treated as 'no cell')", async () => {
    const r = await applyMerge(args({ versions: {} }));
    expect(r).toMatchObject({ ok: false, status: 400 });
  });
  it("a pick whose row is gone, or whose value changed, → 409 review again", async () => {
    h.rows = [];
    expect(await applyMerge(args())).toMatchObject({ ok: false, status: 409, vanished: ["a|2026-12-05"] });
    h.rows = [row("a", "2026-12-05", { file: { kind: "shift", shiftTypeId: "call" } })];
    expect(await applyMerge(args())).toMatchObject({ ok: false, status: 409, vanished: ["a|2026-12-05"] });
  });
  it("only the posted picks apply; nothing picked → 400", async () => {
    expect(await applyMerge(args({ picks: {} }))).toMatchObject({ ok: false, status: 400 });
    expect(await applyMerge(args({ picks: { "a|2026-12-05": "yosched" } }))).toMatchObject({ ok: false, status: 400 });
  });
  it("a blocking warning refuses; a warning the page did not show refuses", async () => {
    h.warnings = new Map([["a|2026-12-05", [{ kind: "locked", id: "locked|a|x", blocking: true, message: "AA is locked." }]]]);
    expect(await applyMerge(args())).toMatchObject({ ok: false, status: 409 });
    h.warnings = new Map([["a|2026-12-05", [{ kind: "staffing", id: "staffing|2026-12-05|short", blocking: false, message: "short" }]]]);
    expect(await applyMerge(args())).toMatchObject({ ok: false, status: 409, unseen: ["staffing|2026-12-05|short"] });
    expect(await applyMerge(args({ seenWarnings: ["staffing|2026-12-05|short"] }))).toMatchObject({ ok: true });
  });
  it("a removal deletes only an unlocked cell", async () => {
    h.live = new Map([["a|2026-12-05", liveCell("call", 5)]]);
    h.rows = [row("a", "2026-12-05", { yosched: "call", file: { kind: "none" }, class: "conflict" })];
    await applyMerge(args({ versions: { "a|2026-12-05": new Date(5).toISOString() }, expect: { "a|2026-12-05": null } }));
    expect(h.log).toContain("delete:a:locked=false");
    expect(h.runCells[0].after).toBeUndefined();
  });
  it("a retry with the same key returns the same run and merges nothing twice", async () => {
    const first = await applyMerge(args());
    h.log = [];
    const again = await applyMerge(args());
    expect(again).toMatchObject({ ok: true, replay: true, runId: (first as { runId: string }).runId });
    expect(h.log.filter((l) => l.startsWith("upsert"))).toEqual([]);
  });
  it("a new file name creates the file identity in the same transaction", async () => {
    await applyMerge(args({ newFileName: "Shared MD schedule" }));
    expect(h.log).toContain("file:Shared MD schedule");
    expect(h.runs[0]).toMatchObject({ fileId: "newfile", fileLabel: "Shared MD schedule" });
    // Review #3656: Apply returns the new file's id, so a download right after records its export.
    expect(await applyMerge(args({ newFileName: "Shared MD schedule", applyKey: "k2" }))).toMatchObject({ ok: true, fileId: "newfile" });
  });
  it("an explicit file pick that can no longer be placed is refused, never skipped (#3615)", async () => {
    h.rows = [row("a", "2026-12-05", { class: "file-blank", file: null, yosched: "or" })];
    expect(await applyMerge(args())).toMatchObject({ ok: false, status: 409, vanished: ["a|2026-12-05"] });
    h.rows = [row("a", "2026-12-05", { class: "in-file-conflict", file: null, fileOptions: [{ kind: "shift", shiftTypeId: "or" }] })];
    expect(await applyMerge(args({ picks: { "a|2026-12-05": { option: 3 } } }))).toMatchObject({ ok: false, status: 409, vanished: ["a|2026-12-05"] });
    expect(h.log.some((l) => l.startsWith("upsert"))).toBe(false);
  });
  it("the locks cover the whole pay periods read for the checks, beyond the range's months (#3615)", async () => {
    h.periods = [{ startDate: new Date("2026-11-22T00:00:00Z"), endDate: new Date("2026-12-05T00:00:00Z"), targetHours: 80 }, { startDate: new Date("2026-12-27T00:00:00Z"), endDate: new Date("2027-02-06T00:00:00Z"), targetHours: 80 }];
    await applyMerge(args());
    expect(h.log).toContain("lock:2026-11-01..2027-02-28:120");
  });
  describe("agreed values (slice 6a)", () => {
    const D = (d: string) => new Date(`${d}T00:00:00Z`);
    it("with a file identity: cells that now agree get the agreed value, stamped with this run, journaled for Undo", async () => {
      h.file = { id: "f1", name: "Shared" };
      h.equal = [{ staffId: "b", date: "2026-12-06", shiftTypeId: null }];
      h.baselines = [{ staffId: "a", date: D("2026-12-05"), value: "call", revision: "old" }];
      const r = await applyMerge(args({ fileId: "f1" }));
      expect(r).toMatchObject({ ok: true });
      const runId = (r as { runId: string }).runId;
      expect(h.baselines.map((b) => [b.staffId, b.value, b.revision])).toEqual([["b", null, runId], ["a", "or", runId]]);
      expect(h.journal).toEqual(expect.arrayContaining([
        expect.objectContaining({ staffId: "a", existed: true, before: "call", beforeRevision: "old", after: "or", afterRevision: runId }),
        expect.objectContaining({ staffId: "b", existed: false, before: null, after: null, afterRevision: runId }),
      ]));
      expect(h.log).toContain("touch:f1");
    });
    it("card #648: the file row is locked right after the days; a rejection where both sides now agree becomes a tombstone of this run, journaled", async () => {
      h.file = { id: "f1", name: "Shared" };
      h.equal = [{ staffId: "b", date: "2026-12-06", shiftTypeId: null }];
      h.rejections = [{ id: "rj1", fileId: "f1", staffId: "b", date: D("2026-12-06"), proposalKey: "shift:or", yoschedValue: "call", cleared: false, revision: "run0", runId: "run0" }];
      const r = await applyMerge(args({ fileId: "f1" }));
      const runId = (r as { runId: string }).runId;
      expect(h.log.slice(1, 3)).toEqual(["lock:2026-11-01..2027-02-28:120", "lockfile:f1"]);
      expect(h.rejections[0]).toMatchObject({ cleared: true, revision: runId, runId });
      expect(h.rejJournal).toEqual([expect.objectContaining({ runId, staffId: "b", existed: true, beforeCleared: false, beforeKey: "shift:or", beforeRevision: "run0", afterRevision: runId })]);
    });
    it("an option chosen from a file that contradicts itself sets no agreed value (the file still disagrees)", async () => {
      h.file = { id: "f1", name: "Shared" };
      h.rows = [row("a", "2026-12-05", { class: "in-file-conflict", file: null, fileOptions: [{ kind: "shift", shiftTypeId: "or" }, { kind: "shift", shiftTypeId: "call" }] })];
      await applyMerge(args({ fileId: "f1", picks: { "a|2026-12-05": { option: 0 } } }));
      expect(h.journal).toEqual([]);
      expect(h.log).not.toContain("baselines:write");
    });
    it("without a file identity nothing is remembered", async () => {
      h.equal = [{ staffId: "b", date: "2026-12-06", shiftTypeId: "or" }];
      await applyMerge(args());
      expect(h.log.filter((l) => l.startsWith("baselines") || l === "journal")).toEqual([]);
    });
    it("an upload that already agrees records the agreement on its own (no schedule change)", async () => {
      h.file = { id: "f1", name: "Shared" };
      h.equal = [{ staffId: "b", date: "2026-12-06", shiftTypeId: "or" }];
      const r = await applyMerge(args({ fileId: "f1", picks: {} }));
      expect(r).toMatchObject({ ok: true });
      expect(h.log.some((l) => l.startsWith("upsert") || l.startsWith("backup"))).toBe(false);
      expect(h.log).toContain("baselines:write");
      expect(h.runs[0].counts).toMatchObject({ placed: 0, removed: 0, agreed: 1 });
    });
    it("nothing to change and nothing to record → 400", async () => {
      expect(await applyMerge(args({ picks: {} }))).toMatchObject({ ok: false, status: 400 });
    });
    // Card #624: a review that compared no date (a date column still to choose) records nothing.
    it("nothing compared → 400, even for a named file that would record agreement", async () => {
      h.datesSeen = [];
      h.file = { id: "f1" } as never;
      const r = await applyMerge(args({ picks: {}, fileId: "f1" } as never));
      expect(r).toMatchObject({ ok: false, status: 400, error: "Nothing was compared yet: choose the file's date column, then compare again." });
      expect(h.log.some((l) => l.startsWith("backup") || l.startsWith("write"))).toBe(false);
    });
  });
});

describe("card #631: the columns imported must not change between the review and Apply (review #3716)", () => {
  it("a different import set → 409, nothing written and no agreed value moved", async () => {
    h.file = { id: "f1", name: "MD" };
    h.rows = []; h.equal = [{ staffId: "a", date: "2026-12-05", shiftTypeId: "icu" }];
    const r = await applyMerge(args({ fileId: "f1", picks: {}, versions: {}, expect: {}, importKey: "staff:1;ded:card" }));
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(h.log.some((x) => x.startsWith("baselines") || x.startsWith("upsert") || x.startsWith("backup"))).toBe(false);
  });
  it("a page older than this sends none → 409", async () => {
    const r = await applyMerge(args({ importKey: null }));
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(h.assignments).toEqual([]);
  });
});
