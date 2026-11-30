import { describe, it, expect, beforeEach, vi } from "vitest";

// Card #611 slice 6b-2b: "Mark as saved to SharePoint" confirms ONE download (review #3654): only
// its cells, each only if the agreed value has not moved since the download and YoSched still
// holds the file's value. Locks first; claimed once; journaled for Undo.

type Row = Record<string, unknown>;
const D = (s: string) => new Date(`${s}T00:00:00Z`);
const h = vi.hoisted(() => ({
  log: [] as string[],
  exports: new Map<string, Row>(),
  baselines: new Map<string, Row>(),
  live: new Map<string, string>(),
  journal: [] as Row[],
  runs: 0,
}));
const k = (staffId: string, date: Date) => `${staffId}|${date.toISOString().slice(0, 10)}`;

vi.mock("../day-cap-db", async (orig) => ({ ...(await orig<typeof import("../day-cap-db")>()), lockDayCaps: async () => { h.log.push("lock"); } }));
vi.mock("../prisma", () => {
  const tx = {
    mergeExport: {
      findUnique: async (a: { where: { id: string } }) => { h.log.push("read"); const e = h.exports.get(a.where.id); return e ? { ...e, file: { name: "Shared" } } : null; },
      updateMany: async (a: { where: { id: string; confirmedAt: null }; data: Row }) => {
        const e = h.exports.get(a.where.id);
        if (!e || e.confirmedAt) return { count: 0 };
        h.log.push("claim"); Object.assign(e, a.data); return { count: 1 };
      },
      update: async (a: { where: { id: string }; data: Row }) => { Object.assign(h.exports.get(a.where.id)!, a.data); return {}; },
    },
    payPeriod: { findMany: async () => [] },
    mergeBaseline: {
      findMany: async () => [...h.baselines.entries()].map(([key, b]) => ({ staffId: key.split("|")[0], date: D(key.split("|")[1]), ...b })),
      deleteMany: async () => ({ count: 0 }),
      createMany: async (a: { data: Row[] }) => { h.log.push("agree"); for (const b of a.data) h.baselines.set(k(b.staffId as string, b.date as Date), { value: b.value, revision: b.revision }); return { count: a.data.length }; },
    },
    assignment: { findMany: async () => [...h.live.entries()].map(([key, v]) => ({ staffId: key.split("|")[0], date: D(key.split("|")[1]), shiftTypeId: v })) },
    mergeRun: { create: async () => ({ id: `run${++h.runs}` }) },
    mergeRunBaseline: { createMany: async (a: { data: Row[] }) => { h.journal.push(...a.data); return { count: a.data.length }; } },
    mergeFile: { update: async () => ({}) },
  };
  return { prisma: { ...tx, $transaction: async (fn: (t: unknown) => unknown) => fn(tx) } };
});

import { confirmExport } from "../merge-confirm";

const exp = (id: string, cells: { staffId: string; date: string; value: string | null; baselineRevision: string | null }[]) =>
  h.exports.set(id, { id, fileId: "f1", fileName: `${id}.xlsx`, rangeStart: D("2026-01-01"), rangeEnd: D("2026-02-28"), confirmedAt: null, confirmedRunId: null, cells: cells.map((c) => ({ ...c, date: D(c.date) })) });
const user = { id: "u1", name: "The owner" };

beforeEach(() => { h.log = []; h.exports = new Map(); h.baselines = new Map(); h.live = new Map(); h.journal = []; h.runs = 0; });

describe("confirmExport", () => {
  it("confirms only THIS download: January stays unconfirmed when only February was saved (#3654)", async () => {
    exp("jan", [{ staffId: "a", date: "2026-01-02", value: "or", baselineRevision: null }]);
    exp("feb", [{ staffId: "a", date: "2026-02-03", value: "call", baselineRevision: null }]);
    h.live.set("a|2026-01-02", "or"); h.live.set("a|2026-02-03", "call");
    const r = await confirmExport("feb", user);
    expect(r).toMatchObject({ ok: true, agreed: 1 });
    expect(h.baselines.has("a|2026-02-03")).toBe(true);
    expect(h.baselines.has("a|2026-01-02")).toBe(false);
    expect(h.exports.get("jan")!.confirmedAt).toBeNull();
  });
  it("overlapping downloads: confirming the older one after the newer skips the cell agreed since", async () => {
    exp("e1", [{ staffId: "a", date: "2026-01-02", value: "or", baselineRevision: "r0" }]);
    exp("e2", [{ staffId: "a", date: "2026-01-02", value: "or", baselineRevision: "r0" }]);
    h.baselines.set("a|2026-01-02", { value: "call", revision: "r0" });
    h.live.set("a|2026-01-02", "or");
    expect(await confirmExport("e2", user)).toMatchObject({ ok: true, agreed: 1 });
    expect(await confirmExport("e1", user)).toMatchObject({ ok: true, agreed: 0, skipped: [{ why: "agreed-since" }] });
  });
  it("a cell YoSched changed since the download is not confirmed", async () => {
    exp("e1", [{ staffId: "a", date: "2026-01-02", value: "or", baselineRevision: null }]);
    h.live.set("a|2026-01-02", "call");
    expect(await confirmExport("e1", user)).toMatchObject({ ok: true, agreed: 0, skipped: [{ why: "changed-since" }] });
    expect(h.baselines.size).toBe(0);
  });
  it("journals what it agreed (the prior value and revision) for Undo", async () => {
    exp("e1", [{ staffId: "a", date: "2026-01-02", value: "or", baselineRevision: "r0" }]);
    h.baselines.set("a|2026-01-02", { value: "call", revision: "r0" });
    h.live.set("a|2026-01-02", "or");
    await confirmExport("e1", user);
    expect(h.journal).toEqual([expect.objectContaining({ existed: true, before: "call", beforeRevision: "r0", after: "or", afterRevision: "run1" })]);
    expect(h.exports.get("e1")).toMatchObject({ confirmedRunId: "run1" });
  });
  it("locks before any read; a second confirm is refused", async () => {
    exp("e1", [{ staffId: "a", date: "2026-01-02", value: "or", baselineRevision: null }]);
    h.live.set("a|2026-01-02", "or");
    await confirmExport("e1", user);
    expect(h.log.indexOf("lock")).toBeLessThan(h.log.indexOf("claim"));
    expect(await confirmExport("e1", user)).toMatchObject({ ok: false, status: 409 });
  });
  it("a download with no differing cells can still be confirmed (and recorded)", async () => {
    exp("e0", []);
    expect(await confirmExport("e0", user)).toMatchObject({ ok: true, agreed: 0 });
    expect(h.exports.get("e0")).toMatchObject({ confirmedRunId: "run1" });
  });
  it("an unknown download → 404", async () => {
    expect(await confirmExport("nope", user)).toMatchObject({ ok: false, status: 404 });
  });
});
