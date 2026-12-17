import { describe, it, expect, beforeEach, vi } from "vitest";

// Card #611 slice 5: Undo a merge. Every day of the affected months is locked first; the run can
// be undone once; a cell goes back only when it is EXACTLY as the merge left it (shift, lock,
// provenance, notes, who and when): a notes-only edit, or an edit away and back, leaves it alone.

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({
  log: [] as string[], run: null as Row | null, cells: [] as Row[], current: new Map<string, Row>(),
  staffIds: ["a", "b"], shiftIds: ["or", "call"], warnings: new Map<string, { message: string }[]>(),
  journal: [] as Row[], baselines: new Map<string, Row>(), fileId: "f1" as string | null,
  rejJournal: [] as Row[], rejections: [] as Row[],
  // Card #648 slice 3: file changes decided by the run, and their uploads.
  pending: [] as Row[], imports: new Map<string, Row>(),
}));
vi.mock("../pay-periods-server", () => ({ getPayPeriods: async () => [] }));
vi.mock("../merge-review-run", async (orig) => ({
  ...(await orig<typeof import("../merge-review-run")>()),
  loadMergeData: async () => ({ cells: [] }),
  checkRows: () => h.warnings,
}));

vi.mock("../versions-db", () => ({ saveBackupVersions: async (_t: unknown, months: { year: number; month: number }[]) => { h.log.push(`backup:${months.map((m) => `${m.year}-${m.month}`).join(",")}`); } }));
vi.mock("../day-cap-db", async (orig) => ({
  ...(await orig<typeof import("../day-cap-db")>()),
  lockDayCaps: async (_t: unknown, dates: string[]) => { h.log.push(`lock:${dates[0]}..${dates[dates.length - 1]}`); },
}));
vi.mock("../prisma", () => {
  const key = (s: string, d: Date) => `${s}|${d.toISOString().slice(0, 10)}`;
  const tx = {
    $queryRaw: async (s: TemplateStringsArray, id: string) => { h.log.push(`${s.join("?").includes("merge_imports") ? "lockimport" : "lockfile"}:${id}`); return []; },
    mergePendingCell: {
      findMany: async (a: { where: { decisionRunId: string } }) => h.pending.filter((c) => c.decisionRunId === a.where.decisionRunId).map((c) => ({ ...c, import: h.imports.get(c.importId as string) })),
      updateMany: async (a: { where: { id: string; decisionRunId: string }; data: Row }) => {
        const c = h.pending.find((x) => x.id === a.where.id && x.decisionRunId === a.where.decisionRunId);
        if (!c) return { count: 0 };
        h.log.push(`pending:${c.id}`); Object.assign(c, a.data); return { count: 1 };
      },
    },
    mergeImport: {
      updateMany: async (a: { where: { id: string; closedByRunId: string }; data: Row }) => {
        const i = h.imports.get(a.where.id);
        if (!i || i.closedByRunId !== a.where.closedByRunId) return { count: 0 };
        h.log.push(`reopen:${a.where.id}`); Object.assign(i, a.data); return { count: 1 };
      },
    },
    // Card #648: remembered rejections, restored by compare-and-set.
    mergeRejection: {
      findMany: async () => h.rejections.map((r) => ({ ...r })),
      update: async (a: { where: { id: string }; data: Row }) => { h.log.push(`rejection:restore:${a.where.id}`); Object.assign(h.rejections.find((r) => r.id === a.where.id)!, a.data); return {}; },
      delete: async (a: { where: { id: string } }) => { h.log.push(`rejection:delete:${a.where.id}`); h.rejections = h.rejections.filter((r) => r.id !== a.where.id); return {}; },
    },
    mergeRun: {
      findUnique: async () => (h.run ? { ...h.run, fileId: h.fileId, cells: h.cells, baselines: h.journal, rejections: h.rejJournal } : null),
      updateMany: async (a: { where: Row; data: Row }) => {
        if (!h.run || h.run.undoState !== a.where.undoState) return { count: 0 };
        h.log.push(`run:${a.data.undoState}`);
        Object.assign(h.run, a.data);
        return { count: 1 };
      },
    },
    staff: { findMany: async () => h.staffIds.map((id) => ({ id })) },
    // Card #1030 S3 (review #7436): Undo reads the box (staff × dates) and keeps exact cells, then
    // deletes this run's agreed values by id and re-creates the ones that existed, in chunks.
    mergeBaseline: {
      findMany: async (a: { where: { staffId: { in: string[] }; date: { gte: Date; lte: Date } } }) => {
        h.log.push(`baseline:box:${a.where.staffId.in.join(",")}:${a.where.date.gte.toISOString().slice(0, 10)}..${a.where.date.lte.toISOString().slice(0, 10)}`);
        return [...h.baselines.entries()].map(([k, b]) => ({ ...b, id: k }));
      },
      deleteMany: async (a: { where: { id: { in: string[] } } }) => {
        for (const k of a.where.id.in) { h.log.push(`baseline:delete:${k}`); h.baselines.delete(k); }
        return { count: a.where.id.in.length };
      },
      createMany: async (a: { data: (Row & { staffId: string; date: Date })[] }) => {
        for (const d of a.data) {
          const k = `${d.staffId}|${d.date.toISOString().slice(0, 10)}`;
          h.log.push(`baseline:set:${k}`); h.baselines.set(k, { ...d });
        }
        return { count: a.data.length };
      },
    },
    mergeFile: { update: async () => { h.log.push("touch"); return {}; } },
    mergeExport: { updateMany: async (a: { where: { confirmedRunId: string } }) => { h.log.push(`export:unconfirm:${a.where.confirmedRunId}`); return { count: 1 }; } },
    shiftType: { findMany: async () => h.shiftIds.map((id) => ({ id })) },
    assignment: {
      findMany: async () => [...h.current.values()],
      deleteMany: async (a: { where: { staffId: string; date: Date; isLocked: boolean } }) => { h.log.push(`delete:${a.where.staffId}`); h.current.delete(key(a.where.staffId, a.where.date)); return { count: 1 }; },
      upsert: async (a: { where: { staffId_date: { staffId: string; date: Date } }; update: Row; create: Row }) => { h.log.push(`restore:${a.where.staffId_date.staffId}`); return {}; },
    },
  };
  return { prisma: { ...tx, $transaction: async (fn: (t: unknown) => Promise<unknown>) => fn(tx) } };
});

import { undoMerge } from "../merge-undo";

const D = new Date("2026-12-05T00:00:00Z");
const after = { shiftTypeId: "or", isLocked: false, source: "imported", autoMonth: null, autoShiftTypeId: null, notes: null, updatedBy: "u1", updatedAt: new Date(9).toISOString() };
const before = { shiftTypeId: "call", isLocked: false, source: "manual", autoMonth: null, autoShiftTypeId: null, notes: "keep", updatedBy: "u0", updatedAt: new Date(5).toISOString() };
const liveAs = (staffId: string, s: typeof after, over: Row = {}) => ({ staffId, date: D, ...s, updatedAt: new Date(s.updatedAt), ...over });

beforeEach(() => {
  h.log = []; h.staffIds = ["a", "b"]; h.shiftIds = ["or", "call"]; h.warnings = new Map();
  h.journal = []; h.baselines = new Map(); h.fileId = "f1"; h.rejJournal = []; h.rejections = [];
  h.pending = []; h.imports = new Map();
  h.run = { id: "run1", undoState: "none" };
  h.cells = [
    // JSON from the database: keys in another order than the code writes them.
    { staffId: "a", date: D, before, after: Object.fromEntries(Object.entries(after).reverse()) },
    { staffId: "b", date: D, before: null, after },
  ];
  h.current = new Map([["a|2026-12-05", liveAs("a", after)], ["b|2026-12-05", liveAs("b", after)]]);
});

describe("undoMerge", () => {
  it("every cell as the merge left it → all go back; locks, then the run, then the backup, then writes", async () => {
    const r = await undoMerge("run1", { id: "u2" });
    expect(r).toMatchObject({ ok: true, state: "full", leftAlone: [] });
    expect(h.log).toEqual(["lock:2026-12-01..2027-01-31", "lockfile:f1", "run:full", "backup:2026-11", "restore:a", "delete:b"]);
  });
  it("a notes-only edit since the merge → that cell is left alone and listed", async () => {
    h.current.set("a|2026-12-05", liveAs("a", after, { notes: "added later" }));
    const r = await undoMerge("run1", { id: "u2" });
    expect(r).toMatchObject({ ok: true, state: "partial", leftAlone: [{ staffId: "a", date: "2026-12-05" }] });
    expect(h.log).not.toContain("restore:a");
    expect(h.log).toContain("delete:b");
  });
  it("an edit away and back (same shift, a newer time) → left alone", async () => {
    h.current.set("a|2026-12-05", liveAs("a", after, { updatedAt: new Date(20) }));
    const r = await undoMerge("run1", { id: "u2" });
    expect(r).toMatchObject({ state: "partial", leftAlone: [{ staffId: "a" }] });
  });
  it("a cell deleted or locked since → left alone", async () => {
    h.current.delete("a|2026-12-05");
    h.current.set("b|2026-12-05", liveAs("b", after, { isLocked: true }));
    const r = await undoMerge("run1", { id: "u2" });
    expect(r).toMatchObject({ state: "partial" });
    expect((r as { leftAlone: unknown[] }).leftAlone).toHaveLength(2);
    expect(h.log.filter((l) => l.startsWith("restore") || l.startsWith("delete"))).toEqual([]);
  });
  it("a second Undo → 409; an unknown run → 404", async () => {
    await undoMerge("run1", { id: "u2" });
    expect(await undoMerge("run1", { id: "u2" })).toMatchObject({ ok: false, status: 409 });
    h.run = null;
    expect(await undoMerge("nope", { id: "u2" })).toMatchObject({ ok: false, status: 404 });
  });
  it("a cell whose original shift or person was deleted since is left alone and listed, not an error (#3615)", async () => {
    h.shiftIds = ["or"]; // "call", a's shift before the merge, is gone
    const r = await undoMerge("run1", { id: "u2" });
    expect(r).toMatchObject({ ok: true, state: "partial", leftAlone: [{ staffId: "a", date: "2026-12-05", why: "deleted" }] });
    expect(h.log).not.toContain("restore:a");
    expect(h.log).toContain("delete:b");
  });
  it("scheduling rules are reported, never blocking (#3615)", async () => {
    h.warnings = new Map([["a|2026-12-05", [{ message: "AA is not eligible for CALL on 2026-12-05." }]]]);
    const r = await undoMerge("run1", { id: "u2" });
    expect(r).toMatchObject({ ok: true, state: "full", warnings: ["AA is not eligible for CALL on 2026-12-05."] });
    expect(h.log).toContain("restore:a");
  });
  describe("agreed values (slice 6a)", () => {
    const jr = (staffId: string, over: Row = {}) => ({ staffId, date: D, existed: true, before: "call", beforeRevision: "old", after: "or", afterRevision: "run1", ...over });
    const bl = (staffId: string, revision: string, value: string | null = "or") => [`${staffId}|2026-12-05`, { staffId, date: D, value, revision }] as const;
    it("puts each agreed value back while it still carries this run's revision (deleting one that did not exist)", async () => {
      h.journal = [jr("a"), jr("b", { existed: false, before: null, beforeRevision: null })];
      h.baselines = new Map([bl("a", "run1"), bl("b", "run1")]);
      const r = await undoMerge("run1", { id: "u2" });
      expect(r).toMatchObject({ ok: true, state: "full" });
      expect(h.baselines.get("a|2026-12-05")).toMatchObject({ value: "call", revision: "old" });
      expect(h.baselines.has("b|2026-12-05")).toBe(false);
      expect(h.log).toContain("touch");
    });
    it("a later agreement (another revision, even the same value) is left alone and makes it partial", async () => {
      h.journal = [jr("a")];
      h.baselines = new Map([bl("a", "run2")]);
      const r = await undoMerge("run1", { id: "u2" });
      expect(r).toMatchObject({ ok: true, state: "partial", agreedLeftAlone: 1 });
      expect(h.baselines.get("a|2026-12-05")).toMatchObject({ revision: "run2" });
    });
    it("a run that only recorded agreement can be undone", async () => {
      h.cells = [];
      h.journal = [jr("a")];
      h.baselines = new Map([bl("a", "run1")]);
      const r = await undoMerge("run1", { id: "u2" });
      expect(r).toMatchObject({ ok: true, state: "full" });
      expect(h.log).toContain("baseline:set:a|2026-12-05");
      // One bounded read: the run's people × its dates, never a parameter per cell.
      expect(h.log).toContain("baseline:box:a:2026-12-05..2026-12-05");
    });
    it("card #648: a run that only rejected can be undone (its dates come from its rejections); the rejection goes back by its revision", async () => {
      h.cells = [];
      h.rejJournal = [{ staffId: "a", date: new Date("2026-12-05T00:00:00Z"), existed: true, beforeCleared: true, beforeKey: "shift:or", beforeYosched: "call", beforeRevision: "run0", beforeRunId: "run0", afterRevision: "run1" }];
      h.rejections = [{ id: "rj1", staffId: "a", date: new Date("2026-12-05T00:00:00Z"), proposalKey: "shift:x", cleared: false, revision: "run1" }];
      const r = await undoMerge("run1", { id: "u2" });
      expect(r).toMatchObject({ ok: true, state: "full", rejectionsLeftAlone: 0 });
      expect(h.log.slice(0, 2)).toEqual(["lock:2026-12-01..2027-01-31", "lockfile:f1"]);
      expect(h.rejections[0]).toMatchObject({ proposalKey: "shift:or", cleared: true, revision: "run0" });
    });
    it("card #648: a rejection a later decision replaced is left alone and makes the Undo partial", async () => {
      h.cells = [];
      h.rejJournal = [{ staffId: "a", date: new Date("2026-12-05T00:00:00Z"), existed: false, beforeCleared: false, beforeKey: null, beforeYosched: null, beforeRevision: null, beforeRunId: null, afterRevision: "run1" }];
      h.rejections = [{ id: "rj1", staffId: "a", date: new Date("2026-12-05T00:00:00Z"), proposalKey: "shift:x", cleared: false, revision: "run2" }];
      const r = await undoMerge("run1", { id: "u2" });
      expect(r).toMatchObject({ ok: true, state: "partial", rejectionsLeftAlone: 1 });
      expect(h.rejections).toHaveLength(1);
    });
    it("a forgotten file identity is never recreated: its agreed values are skipped and reported", async () => {
      h.fileId = null;
      h.journal = [jr("a")];
      const r = await undoMerge("run1", { id: "u2" });
      expect(r).toMatchObject({ ok: true, state: "partial", agreedLeftAlone: 1 });
      expect(h.log.some((l) => l.startsWith("baseline:"))).toBe(false);
    });
  });
  describe("undoing a 'marked as saved' confirmation (slice 6b-2b, #3656)", () => {
    it("works even when it agreed nothing, and makes the download confirmable again", async () => {
      h.run = { id: "run1", undoState: "none", direction: "confirm-export" };
      h.cells = [];
      h.journal = [];
      const r = await undoMerge("run1", { id: "u2" });
      expect(r).toMatchObject({ ok: true, state: "full" });
      expect(h.log).toContain("export:unconfirm:run1");
    });
    it("an ordinary merge that changed nothing still can't be undone", async () => {
      h.run = { id: "run1", undoState: "none", direction: "into-yosched" };
      h.cells = [];
      h.journal = [];
      expect(await undoMerge("run1", { id: "u2" })).toMatchObject({ ok: false, status: 409 });
    });
  });

  describe("card #648 slice 3: file changes decided on the schedule", () => {
    const decidedOnly = (imp: Row, cellId = "p1") => {
      h.cells = []; h.journal = []; h.rejJournal = [];
      h.imports = new Map([["imp1", imp]]);
      h.pending = [{ id: cellId, importId: "imp1", date: D, status: "approved", decisionRunId: "run1", revision: "after" }];
    };
    it("a run that only decided (an option YoSched already had) is undoable: the cell goes back to pending with a new revision, the upload reopens", async () => {
      decidedOnly({ id: "imp1", generation: 4, closedAt: new Date(), closedByRunId: "run1", file: { importGeneration: 4 } });
      const r = await undoMerge("run1", { id: "u2" });
      expect(r).toMatchObject({ ok: true, state: "full", pendingRestored: 1, pendingLeftAlone: 0 });
      expect(h.log).toContain("lockimport:imp1");
      expect(h.log.indexOf("lockfile:f1")).toBeLessThan(h.log.indexOf("lockimport:imp1"));
      expect(h.pending[0]).toMatchObject({ status: "pending", decisionRunId: null });
      expect(h.pending[0].revision).not.toBe("after");
      expect(h.log).toContain("reopen:imp1");
    });
    it("a newer upload replaced the changes (the generation moved on): the cell and the upload are left alone, partial", async () => {
      decidedOnly({ id: "imp1", generation: 4, closedAt: new Date(), closedByRunId: "run1", file: { importGeneration: 5 } });
      const r = await undoMerge("run1", { id: "u2" });
      expect(r).toMatchObject({ ok: true, state: "partial", pendingRestored: 0, pendingLeftAlone: 1 });
      expect(h.pending[0]).toMatchObject({ status: "approved", decisionRunId: "run1" });
      expect(h.log.some((l) => l.startsWith("reopen:") || l.startsWith("pending:"))).toBe(false);
    });
    it("an upload still open (others wait) keeps open; an upload closed by another run is not reopened and its cells stay", async () => {
      decidedOnly({ id: "imp1", generation: 4, closedAt: null, closedByRunId: null, file: { importGeneration: 4 } });
      expect(await undoMerge("run1", { id: "u2" })).toMatchObject({ ok: true, state: "full", pendingRestored: 1 });
      expect(h.log.some((l) => l.startsWith("reopen:"))).toBe(false);
      h.run = { id: "run1", undoState: "none" }; h.log = [];
      decidedOnly({ id: "imp1", generation: 4, closedAt: new Date(), closedByRunId: "run2", file: { importGeneration: 4 } });
      expect(await undoMerge("run1", { id: "u2" })).toMatchObject({ ok: true, state: "partial", pendingLeftAlone: 1 });
      expect(h.log.some((l) => l.startsWith("reopen:") || l.startsWith("pending:"))).toBe(false);
    });
  });
});
