import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import ExcelJS from "exceljs";
import { startTestPg, type TestPg } from "./pg-harness";
import { MERGE_SETTINGS_DEFAULTS, type MergeSettings } from "../merge-settings";
import type { Timeline, TimelineEvent } from "../merge-timeline";

// Card #1030 S4 on a REAL Postgres (a private embedded server; never the live database): one file's
// timeline for one month, built from what Show, decide, Undo, export and the stamped re-import really
// write. Failure paths first: an empty month, a forgotten file, the month's edges, Undo, a newer
// import replacing an older one, an import with nothing to decide, a pruned run, every limit
// (review #7447 W1–W3), and a large month read without one query parameter per cell (card #1034).

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const USER = { id: "u1-secret-id", name: "The owner" };
const OTHER = { id: "u2-secret-id", name: "A scheduler" };
// The first comparison approves the file's value like any change (no per-cell choice in these fixtures).
const S: MergeSettings = { ...MERGE_SETTINGS_DEFAULTS, pickFirstSync: "file" };
// AB and CD in January, plus one day in February (outside the month asked for).
const RANGE = { start: "2027-01-04", end: "2027-02-01" };
const FILE = new TextEncoder().encode("DATE,AB,CD\n2027-01-04,D,E\n2027-01-05,E,D\n2027-02-01,D,D\n");

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
async function timeline(fileId = "mf", month = "2027-01"): Promise<Timeline | null> {
  const { loadTimeline } = await import("../merge-timeline");
  const { prisma } = await import("@/lib/prisma");
  return inSchedule(() => prisma.$transaction((tx) => loadTimeline(tx, fileId, month), { isolationLevel: "RepeatableRead" }));
}
const only = <K extends TimelineEvent["kind"]>(t: Timeline | null, kind: K) => (t?.events ?? []).filter((e): e is Extract<TimelineEvent, { kind: K }> => e.kind === kind);

async function show(stageKey: string, bytes = FILE, user = USER, name = "Shared.csv") {
  const base = { fileName: name, bytes, range: RANGE, fileId: "mf", settings: S };
  const { runReview } = await import("../merge-review-run");
  const { stageMerge } = await import("../merge-stage");
  return inSchedule(async () => {
    const r = await runReview(base);
    if (!r.ok) throw new Error(r.error);
    const s = await stageMerge({ ...base, importKey: r.review.importKey as string, stageKey, newFileName: null, user });
    if (!s.ok) throw new Error(JSON.stringify(s));
    return s;
  });
}
const pending = async (stageKey: string, staff: string, date: string) => (await q(
  `SELECT c.id, c."importId", c.revision FROM public.merge_pending_cells c JOIN public.merge_imports i ON i.id = c."importId"
   WHERE i."stageKey" = $1 AND c."staffId" = $2 AND c.date = $3 AND c.status = 'pending'`, [stageKey, staff, date])).rows[0] as { id: string; importId: string; revision: string };
const liveVersion = async (staff: string, date: string) => {
  const r = (await q(`SELECT "updatedAt" FROM public.assignments WHERE "staffId" = $1 AND date = $2`, [staff, date])).rows[0];
  return r ? new Date(r.updatedAt).toISOString() : null;
};
async function decide(stageKey: string, picks: { staff: string; date: string; action: "approve" | "reject" }[], applyKey: string, user = USER) {
  const { decidePending } = await import("../merge-decide");
  const cells = await Promise.all(picks.map(async (p) => ({ c: await pending(stageKey, p.staff, p.date), p })));
  const decisions = await Promise.all(cells.map(async ({ c, p }) => ({ cellId: c.id, revision: c.revision, action: p.action, version: await liveVersion(p.staff, p.date) })));
  const send = (key: string, seenWarnings: string[]) => inSchedule(() => decidePending({ importId: cells[0].c.importId, decisions, seenWarnings, applyKey: key, user, settings: S }));
  let r = await send(applyKey, []);
  const unseen = (r as { unseen?: string[] }).unseen;
  if (unseen?.length) r = await send(`${applyKey}+seen`, unseen);
  if (!r.ok) throw new Error(JSON.stringify(r));
  return r.runId;
}
async function undo(runId: string) {
  const { undoMerge } = await import("../merge-undo");
  const u = await inSchedule(() => undoMerge(runId, USER, S));
  if (!u.ok) throw new Error(JSON.stringify(u));
  return u;
}

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('s1', 'Ann Baker', 'AB', 'et', now()), ('s2', 'Cy Dunn', 'CD', 'et', now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now())`);
  await q(`INSERT INTO staff_eligible_shifts (id, "staffId", "shiftTypeId") VALUES ('el1', 's1', 'd'), ('el2', 's1', 'e'), ('el3', 's2', 'd'), ('el4', 's2', 'e')`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);
beforeEach(async () => {
  await q(`DELETE FROM public.merge_runs`);
  await q(`DELETE FROM public.merge_imports`);
  await q(`DELETE FROM public.merge_exports`);
  await q(`DELETE FROM public.merge_baselines`);
  await q(`DELETE FROM public.merge_files`);
  await q(`DELETE FROM public.assignments`);
  await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now()), ('mf2', 'Other', now())`);
});

describe("card #1030 S4: a file's timeline for a month (real database)", () => {
  it("an empty month has no events; an unknown or forgotten file is null", async () => {
    expect(await timeline("mf", "2027-01")).toMatchObject({ fileName: "Shared", month: "2027-01", events: [], truncated: { imports: false, runs: false, exports: false, cells: false } });
    expect(await timeline("nope")).toBeNull();
    await show("k1");
    await q(`DELETE FROM public.merge_files WHERE id = 'mf'`); // Forget: the cascade takes its history
    expect(await timeline("mf")).toBeNull();
  }, 60_000);

  it("an import lists only the month's differences, who showed it, and stays open", async () => {
    await show("k1");
    const t = await timeline();
    const [imp] = only(t, "import");
    expect(only(t, "import")).toHaveLength(1);
    expect(imp).toMatchObject({ by: "The owner", fileName: "Shared.csv", range: RANGE, differences: 4, byClass: { "first-sync": 4 }, byStatus: { pending: 4 }, fate: "open", fateAt: null });
    expect(imp.cells.map((c) => `${c.staffId}@${c.date}`)).toEqual(["s1@2027-01-04", "s2@2027-01-04", "s1@2027-01-05", "s2@2027-01-05"]);
    expect(imp.cells[0]).toMatchObject({ class: "first-sync", yosched: null, proposal: { kind: "shift", id: "d" }, status: "pending", decidedAt: null, decidedBy: null, deciderGone: false });
    // February is its own month.
    expect(only(await timeline("mf", "2027-02"), "import")[0]).toMatchObject({ differences: 2 });
    expect(only(await timeline("mf", "2026-12"), "import")).toEqual([]);
    // Another file's timeline does not see it.
    expect((await timeline("mf2"))?.events).toEqual([]);
  }, 60_000);

  it("a decision shows who and when; its Undo keeps the event, marked, with the whole-import counts (W1)", async () => {
    await show("k1");
    const run = await decide("k1", [{ staff: "s1", date: "2027-01-04", action: "approve" }, { staff: "s2", date: "2027-01-04", action: "reject" }], "d1", OTHER);
    let t = await timeline();
    expect(only(t, "decide")).toEqual([expect.objectContaining({ id: run, by: "A scheduler", undo: "none", undoneAt: null, counts: { approved: 1, agreed: 0, rejected: 1 }, wholeImport: null })]);
    const cells = only(t, "import")[0].cells;
    expect(cells.find((c) => c.staffId === "s1" && c.date === "2027-01-04")).toMatchObject({ status: "approved", decidedBy: "A scheduler", decidedAt: expect.any(String) });
    expect(cells.find((c) => c.staffId === "s2" && c.date === "2027-01-04")).toMatchObject({ status: "rejected", decidedBy: "A scheduler" });
    expect(only(t, "import")[0].byStatus).toEqual({ approved: 1, rejected: 1, pending: 2 });

    await undo(run);
    t = await timeline();
    expect(only(t, "decide")).toEqual([expect.objectContaining({ id: run, undo: "full", undoneAt: expect.any(String), counts: null, wholeImport: { placed: 1, removed: 0, agreed: 1, skipped: 0, rejected: 1 } })]);
    // The current import's cells went back to pending, with no decider.
    expect(only(t, "import")[0].byStatus).toEqual({ pending: 4 });
    expect(only(t, "import")[0].cells.every((c) => c.decidedBy === null && c.decidedAt === null)).toBe(true);
  }, 90_000);

  it("an approval of a value YoSched already has counts as agreed (W1)", async () => {
    await show("k1");
    // YoSched gets AB's D on 01-04 after the Show: approving the file's D only records the agreement.
    await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES ('a1', 's1', '2027-01-04', 'd', 'manual', now())`);
    await decide("k1", [{ staff: "s1", date: "2027-01-04", action: "approve" }], "d1");
    const t = await timeline();
    expect(only(t, "decide")[0].counts).toEqual({ approved: 0, agreed: 1, rejected: 0 });
    expect(only(t, "import")[0].cells.find((c) => c.staffId === "s1" && c.date === "2027-01-04")).toMatchObject({ status: "agreed", decidedBy: "The owner" });
  }, 90_000);

  it("a newer import replaces the older one; deciding everything closes an import; nothing to decide is not 'replaced' (W2)", async () => {
    await show("k1", FILE, USER);
    await show("k2", FILE, OTHER, "Shared (2).csv");
    let t = await timeline();
    const [a, b] = only(t, "import");
    expect(a).toMatchObject({ by: "The owner", fate: "replaced", fateAt: expect.any(String), byStatus: { superseded: 4 } });
    expect(a.cells.every((c) => c.status === "superseded" && c.decidedBy === null)).toBe(true);
    expect(b).toMatchObject({ by: "A scheduler", fileName: "Shared (2).csv", fate: "open", byStatus: { pending: 4 } });

    await decide("k2", ["2027-01-04", "2027-01-05", "2027-02-01"].flatMap((date) => [{ staff: "s1", date, action: "reject" as const }, { staff: "s2", date, action: "reject" as const }]), "d2");
    t = await timeline();
    expect(only(t, "import")[1]).toMatchObject({ fate: "all-decided", fateAt: expect.any(String), byStatus: { rejected: 4 } });

    // A third Show of the same file: every difference was rejected and nothing changed, so it has nothing to decide.
    const s = await show("k3");
    expect(s).toMatchObject({ pending: 0 });
    t = await timeline();
    expect(only(t, "import")[2]).toMatchObject({ fate: "nothing-to-decide", differences: 0, cells: [] });
  }, 120_000);

  it("a Show that agrees with YoSched counts its agreements in the month, and is not a separate apply", async () => {
    for (const [id, s, d, v] of [["a1", "s1", "2027-01-04", "d"], ["a2", "s2", "2027-01-04", "e"], ["a3", "s1", "2027-01-05", "e"], ["a4", "s2", "2027-01-05", "d"], ["a5", "s1", "2027-02-01", "d"]]) {
      await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES ($1, $2, $3, $4, 'manual', now())`, [id, s, d, v]);
    }
    await show("k1");
    const t = await timeline();
    expect(only(t, "import")[0]).toMatchObject({ agreed: 4, differences: 0 });
    expect(only(t, "apply")).toEqual([]);
    expect(only(await timeline("mf", "2027-02"), "import")[0]).toMatchObject({ agreed: 1, differences: 1 });
  }, 60_000);

  it("a pruned run: the cell says its decider is gone; a run outside the 200 listed still names its decider (W3); no user id is ever sent", async () => {
    await show("k1");
    const gone = await decide("k1", [{ staff: "s1", date: "2027-01-04", action: "reject" }], "d1");
    const kept = await decide("k1", [{ staff: "s2", date: "2027-01-04", action: "reject" }], "d2", OTHER);
    await q(`DELETE FROM public.merge_runs WHERE id = $1`, [gone]); // as the history's pruning does
    // 201 newer runs of the file push the deciding run out of the list.
    await q(`INSERT INTO public.merge_runs (id, "fileId", "fileLabel", "userName", "fileName", "fileHash", "rangeStart", "rangeEnd", direction, counts, "createdAt")
             SELECT 'filler' || g, 'mf', 'Shared', 'Filler', 'x.csv', '', '2027-01-01', '2027-01-31', 'confirm-export', '{}', now() + g * interval '1 second' FROM generate_series(1, 201) g`);
    const t = await timeline();
    expect(t?.truncated).toMatchObject({ runs: true, imports: false, exports: false, cells: false });
    expect(only(t, "saved")).toHaveLength(200);
    expect(only(t, "decide")).toEqual([]);
    const cells = only(t, "import")[0].cells;
    expect(cells.find((c) => c.staffId === "s1" && c.date === "2027-01-04")).toMatchObject({ status: "rejected", decidedBy: null, deciderGone: true });
    expect(cells.find((c) => c.staffId === "s2" && c.date === "2027-01-04")).toMatchObject({ status: "rejected", decidedBy: "A scheduler", deciderGone: false });
    expect(kept).toBeTruthy();
    const text = JSON.stringify(t);
    expect(text).not.toContain("u1-secret-id");
    expect(text).not.toContain("u2-secret-id");
  }, 120_000);

  it("more than 100 imports or 100 exports in the month say so (W3)", async () => {
    await q(`INSERT INTO public.merge_imports (id, "fileId", "fileName", "fileHash", "importKey", "rangeStart", "rangeEnd", "userName", generation, "stageKey", "closedAt", "createdAt")
             SELECT 'imp' || g, 'mf', 'x.csv', '', 'k', '2027-01-01', '2027-01-31', 'Someone', 0, 'sk' || g, now(), now() + g * interval '1 second' FROM generate_series(1, 101) g`);
    await q(`INSERT INTO public.merge_exports (id, "fileId", "rangeStart", "rangeEnd", layout, "fileName", "exportedAt")
             SELECT 'ex' || g, 'mf', '2027-01-01', '2027-01-31', 'original', 'x.xlsx', now() + g * interval '1 second' FROM generate_series(1, 101) g`);
    const t = await timeline();
    expect(t?.truncated).toEqual({ imports: true, runs: false, exports: true, cells: false });
    expect(only(t, "import")).toHaveLength(100);
    expect(only(t, "export")).toHaveLength(100);
    // The newest are kept, oldest first.
    expect(only(t, "import")[99].id).toBe("imp101");
    expect(only(t, "import")[0].id).toBe("imp2");
  }, 60_000);

  // Card #1036 (review #7452 WARNING): what a listed event shows never depends on another event being listed.
  it("101 imports: a listed decision still counts its cells on the unlisted import, and that import's Show run is not an apply", async () => {
    // AB's E on 01-05 agrees with the file: the Show writes its own run (stage:k1).
    await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES ('a1', 's1', '2027-01-05', 'e', 'manual', now())`);
    await show("k1");
    const run = await decide("k1", [{ staff: "s1", date: "2027-01-04", action: "approve" }, { staff: "s2", date: "2027-01-04", action: "reject" }], "d1");
    // 100 newer imports of the file push k1's import out of the list.
    await q(`INSERT INTO public.merge_imports (id, "fileId", "fileName", "fileHash", "importKey", "rangeStart", "rangeEnd", "userName", generation, "stageKey", "closedAt", "createdAt")
             SELECT 'imp' || g, 'mf', 'x.csv', '', 'k', '2027-01-01', '2027-01-31', 'Someone', 0, 'sk' || g, now(), now() + g * interval '1 second' FROM generate_series(1, 100) g`);
    const t = await timeline();
    expect(t?.truncated).toMatchObject({ imports: true, runs: false });
    expect(only(t, "import").map((i) => i.id)).not.toContain(run);
    // Soft: both defects of review #7452 show at once.
    expect.soft(only(t, "decide")).toEqual([expect.objectContaining({ id: run, counts: { approved: 1, agreed: 0, rejected: 1 } })]);
    expect.soft(only(t, "apply")).toEqual([]);
  }, 120_000);

  it("201 runs: a listed import still counts the agreements its unlisted Show run recorded", async () => {
    for (const [id, s, d, v] of [["a1", "s1", "2027-01-04", "d"], ["a2", "s2", "2027-01-04", "e"], ["a3", "s1", "2027-01-05", "e"], ["a4", "s2", "2027-01-05", "d"]]) {
      await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES ($1, $2, $3, $4, 'manual', now())`, [id, s, d, v]);
    }
    await show("k1");
    await q(`INSERT INTO public.merge_runs (id, "fileId", "fileLabel", "userName", "fileName", "fileHash", "rangeStart", "rangeEnd", direction, counts, "createdAt")
             SELECT 'filler' || g, 'mf', 'Shared', 'Filler', 'x.csv', '', '2027-01-01', '2027-01-31', 'confirm-export', '{}', now() + g * interval '1 second' FROM generate_series(1, 201) g`);
    const t = await timeline();
    expect(t?.truncated).toMatchObject({ imports: false, runs: true });
    expect(only(t, "import")).toEqual([expect.objectContaining({ agreed: 4, differences: 0 })]);
  }, 120_000);

  it("101 exports: a listed marking as saved still says how it was saved; one no export names stays unknown", async () => {
    await q(`INSERT INTO public.merge_exports (id, "fileId", "rangeStart", "rangeEnd", layout, "fileName", "exportedAt", "confirmedAt", "confirmedRunId", "confirmMode")
             VALUES ('e-stamp', 'mf', '2027-01-01', '2027-01-31', 'original', 'a.xlsx', now() - interval '1 day', now(), 'c-stamp', 'stamp'),
                    ('e-hand', 'mf', '2027-01-01', '2027-01-31', 'original', 'b.xlsx', now() - interval '1 day', now(), 'c-hand', 'manual')`);
    await q(`INSERT INTO public.merge_runs (id, "fileId", "fileLabel", "userName", "fileName", "fileHash", "rangeStart", "rangeEnd", direction, counts, "createdAt")
             VALUES ('c-stamp', 'mf', 'Shared', 'The owner', 'a.xlsx', '', '2027-01-01', '2027-01-31', 'confirm-export', '{}', now()),
                    ('c-hand', 'mf', 'Shared', 'The owner', 'b.xlsx', '', '2027-01-01', '2027-01-31', 'confirm-export', '{}', now()),
                    ('c-none', 'mf', 'Shared', 'The owner', 'c.xlsx', '', '2027-01-01', '2027-01-31', 'confirm-export', '{}', now())`);
    await q(`INSERT INTO public.merge_exports (id, "fileId", "rangeStart", "rangeEnd", layout, "fileName", "exportedAt")
             SELECT 'ex' || g, 'mf', '2027-01-01', '2027-01-31', 'original', 'x.xlsx', now() + g * interval '1 second' FROM generate_series(1, 101) g`);
    const t = await timeline();
    expect(t?.truncated).toMatchObject({ exports: true, runs: false });
    expect(only(t, "export").map((e) => e.id)).not.toContain("e-stamp");
    const saved = new Map(only(t, "saved").map((e) => [e.id, e.automatic]));
    expect(Object.fromEntries(saved)).toEqual({ "c-stamp": true, "c-hand": false, "c-none": null });
  }, 60_000);

  it("a large month (170 people × 31 days) is counted in full, lists 5000 cells and says so, with no per-cell query (card #1034)", async () => {
    await q(`INSERT INTO public.merge_imports (id, "fileId", "fileName", "fileHash", "importKey", "rangeStart", "rangeEnd", "userName", generation, "stageKey")
             VALUES ('big', 'mf', 'big.xlsx', '', 'k', '2027-01-01', '2027-01-31', 'Someone', 0, 'skbig')`);
    await q(`INSERT INTO public.merge_pending_cells (id, "importId", "staffId", date, class, proposal, "proposalKey", "baselineKnown", "dedIds", revision)
             SELECT 'c' || p || '-' || d, 'big', 'p' || lpad(p::text, 3, '0'), date '2027-01-01' + (d - 1), 'file-only', '{"kind":"none"}', 'none', true, '{}', 'r'
             FROM generate_series(1, 170) p, generate_series(1, 31) d`);
    const t = await timeline();
    const [imp] = only(t, "import");
    expect(imp.differences).toBe(170 * 31);
    expect(imp.byStatus).toEqual({ pending: 5270 });
    expect(imp.cells).toHaveLength(5000);
    expect(t?.truncated.cells).toBe(true);
    expect(imp.fate).toBe("open");
  }, 120_000);

  it("export → the stamped file imported (saved automatically) → Undo: the export is stamped and not saved; the saved event is undone (W1)", async () => {
    const XRANGE = { start: "2027-01-04", end: "2027-01-05" };
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("JAN 2027");
    ws.addRow(["DATE", "AB", "CD"]);
    ws.addRow(["2027-01-04", "D", "E"]);
    ws.addRow(["2027-01-05", "", ""]);
    const up = new Uint8Array(await wb.xlsx.writeBuffer());
    const { runExport } = await import("../merge-export-run");
    const { recordExport } = await import("../merge-export-record");
    const { runReview } = await import("../merge-review-run");
    const ex = await inSchedule(async () => {
      const r = await runExport({ fileName: "Shared.xlsx", bytes: up, range: XRANGE, settings: S, fileId: "mf", layout: "original", stampId: crypto.randomUUID(), user: USER });
      if (!r.ok) throw new Error(r.error);
      const fin = await recordExport(r, XRANGE, S.fileDays);
      if (!fin.ok) throw new Error(fin.error);
      return fin;
    });
    const id = ex.recorded!.id;
    let t = await timeline();
    expect(only(t, "export")).toEqual([expect.objectContaining({ id, fileName: expect.stringContaining("Shared"), layout: "original", range: XRANGE, cells: 4, saved: null, savedAt: null, stampUndone: false })]);

    const rv = await inSchedule(() => runReview({ fileName: "Renamed.xlsx", bytes: ex.bytes, range: XRANGE, fileId: "mf", settings: S, user: OTHER }));
    if (!rv.ok) throw new Error(rv.error);
    t = await timeline();
    expect(only(t, "export")[0]).toMatchObject({ saved: "automatically", savedAt: expect.any(String) });
    const [saved] = only(t, "saved");
    expect(saved).toMatchObject({ by: "A scheduler", undo: "none", agreed: 4, skipped: 0, automatic: true });
    // Oldest first: the export, then its marking as saved.
    expect(t!.events.map((e) => e.kind)).toEqual(["export", "saved"]);

    await undo(saved.id);
    t = await timeline();
    expect(only(t, "export")[0]).toMatchObject({ saved: null, savedAt: null, stampUndone: true });
    expect(only(t, "saved")[0]).toMatchObject({ undo: "full", undoneAt: expect.any(String), automatic: null });
  }, 120_000);
});
