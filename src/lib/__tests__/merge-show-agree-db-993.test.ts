import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import { MERGE_SETTINGS_DEFAULTS } from "../merge-settings";

// Card #993 P5-1 on a REAL Postgres (a private embedded server; never the live database), end to end
// through stageMerge with a real file: "Show on the schedule" records the cells where the file and
// YoSched already agree as the file's agreed values (one zero-write run, in the Show's transaction),
// a re-Show of an agreeing file writes nothing, Undo puts the earlier agreed values back (leaving one
// agreed again since alone), and the next Show classes a cell YoSched changed since as "yosched-only"
// (without P5-1 it had no agreed value and was "first-sync").

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const RANGE = { start: "2027-01-04", end: "2027-01-05" };
const USER = { id: "u1", name: "The owner" };
const FILE = new TextEncoder().encode("DATE,AB,CD\n2027-01-04,D,E\n2027-01-05,E,\n");

/** As a route runs: inside the schedule, holding its write gate shared. */
async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
const base = { fileName: "Shared.csv", bytes: FILE, range: RANGE, fileId: "mf", settings: MERGE_SETTINGS_DEFAULTS };
// Card #1015: "Ask each time" stages a change only YoSched made (the default keeps it, unstaged).
const ASK = { ...base, settings: { ...MERGE_SETTINGS_DEFAULTS, pickYoschedOnly: "ask" as const } };
async function show(stageKey: string, b: typeof base = base) {
  const { runReview } = await import("../merge-review-run");
  const { stageMerge } = await import("../merge-stage");
  return inSchedule(async () => {
    const r = await runReview(b);
    if (!r.ok) throw new Error(r.error);
    return stageMerge({ ...b, importKey: r.review.importKey as string, stageKey, newFileName: null, user: USER });
  });
}
const baselines = async () => (await q(`SELECT "staffId", to_char(date, 'YYYY-MM-DD') AS date, value, revision FROM public.merge_baselines WHERE "fileId" = 'mf' ORDER BY "staffId", date`)).rows;
const runs = async () => (await q(`SELECT id, "applyKey", direction, counts FROM public.merge_runs ORDER BY "createdAt"`)).rows;

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES
    ('s1', 'Ann Baker', 'AB', 'et', now()), ('s2', 'Cy Dunn', 'CD', 'et', now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES
    ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now())`);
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
  await q(`DELETE FROM public.merge_files`);
  await q(`DELETE FROM public.assignments`);
  await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now())`);
  // Both sides agree on 01-04 for both people; on 01-05 the file gives AB an E that YoSched lacks.
  await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES
    ('a1', 's1', '2027-01-04', 'd', 'manual', now()), ('a2', 's2', '2027-01-04', 'e', 'manual', now())`);
});

describe("card #993 P5-1: Show records what already agrees (real database)", () => {
  it("records the agreeing cells as one run in the Show; a re-Show of the agreeing file writes no second run", async () => {
    // An earlier agreed value for CD that the file no longer matches (it is the before-image).
    await q(`INSERT INTO public.merge_baselines (id, "fileId", "staffId", date, value, revision, "updatedAt") VALUES ('b0', 'mf', 's2', '2027-01-04', 'd', 'r0', now())`);
    const r = await show("k1");
    // CD on 01-05: empty in the file and in YoSched, so that agrees too (as Apply recorded it).
    expect(r).toMatchObject({ ok: true, replay: false, pending: 1, agreed: 3 });
    const [run] = await runs();
    expect(run).toMatchObject({ applyKey: "stage:k1", direction: "into-yosched", counts: { placed: 0, removed: 0, agreed: 3 } });
    expect(await baselines()).toEqual([
      { staffId: "s1", date: "2027-01-04", value: "d", revision: run.id },
      { staffId: "s2", date: "2027-01-04", value: "e", revision: run.id },
      { staffId: "s2", date: "2027-01-05", value: null, revision: run.id },
    ]);
    expect((await q(`SELECT "staffId", to_char(date, 'YYYY-MM-DD') AS date, existed, before, after FROM public.merge_run_baselines ORDER BY "staffId", date`)).rows).toEqual([
      { staffId: "s1", date: "2027-01-04", existed: false, before: null, after: "d" },
      { staffId: "s2", date: "2027-01-04", existed: true, before: "d", after: "e" },
      { staffId: "s2", date: "2027-01-05", existed: false, before: null, after: null },
    ]);
    // The schedule itself is untouched.
    expect((await q(`SELECT count(*)::int AS n FROM public.assignments`)).rows[0].n).toBe(2);

    // A retry with the same stage key: the same answer, no second run.
    expect(await show("k1")).toMatchObject({ ok: true, replay: true, agreed: 3 });
    // A new Show of the same file: nothing to record.
    expect(await show("k2")).toMatchObject({ ok: true, replay: false, agreed: 0 });
    expect(await runs()).toHaveLength(1);
  }, 60_000);

  it("the next Show classes a cell YoSched changed since as yosched-only, with the agreed value it knew", async () => {
    await show("k1");
    await q(`UPDATE public.assignments SET "shiftTypeId" = 'e', "updatedAt" = now() WHERE id = 'a1'`);
    const second = await show("k2", ASK);
    const cell = (await q(`SELECT c.class, c."baselineKnown", c.baseline FROM public.merge_pending_cells c JOIN public.merge_imports i ON i.id = c."importId"
      WHERE i."stageKey" = 'k2' AND c."staffId" = 's1' AND c.date = '2027-01-04'`)).rows;
    expect(cell).toEqual([{ class: "yosched-only", baselineKnown: true, baseline: "d" }]);
    expect(second).toMatchObject({ ok: true, agreed: 0 });
  }, 60_000);

  it("Undo of that run restores the earlier agreed values and leaves alone one agreed again since", async () => {
    await q(`INSERT INTO public.merge_baselines (id, "fileId", "staffId", date, value, revision, "updatedAt") VALUES ('b0', 'mf', 's2', '2027-01-04', 'd', 'r0', now())`);
    await show("k1");
    const [run] = await runs();
    // AB's agreed value was set again by a later merge (its revision moved on).
    await q(`UPDATE public.merge_baselines SET revision = 'later' WHERE "staffId" = 's1'`);
    const { undoMerge } = await import("../merge-undo");
    const u = await inSchedule(() => undoMerge(run.id, USER));
    expect(u).toMatchObject({ ok: true });
    expect(await baselines()).toEqual([
      { staffId: "s1", date: "2027-01-04", value: "d", revision: "later" },
      { staffId: "s2", date: "2027-01-04", value: "d", revision: "r0" },
    ]);
  }, 60_000);

  it("review #7168 W1: an agreeing cell with an active rejection: the rejection is cleared and the run written", async () => {
    await show("k1");
    // Someone later rejected a proposal there; the agreed value stays the same.
    await q(`INSERT INTO public.merge_rejections (id, "fileId", "staffId", date, "proposalKey", "yoschedValue", revision, "updatedAt")
      VALUES ('rj', 'mf', 's1', '2027-01-04', 'shift:e', 'd', 'rr', now())`);
    expect(await show("k2")).toMatchObject({ ok: true, agreed: 1 });
    expect((await q(`SELECT cleared FROM public.merge_rejections WHERE id = 'rj'`)).rows[0].cleared).toBe(true);
    expect(await runs()).toHaveLength(2);
  }, 60_000);

  it("a refused Show (the review key moved) records nothing", async () => {
    const { stageMerge } = await import("../merge-stage");
    const r = await inSchedule(() => stageMerge({ ...base, importKey: "v2:stale", stageKey: "k1", newFileName: null, user: USER }));
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(await runs()).toEqual([]);
    expect(await baselines()).toEqual([]);
  }, 60_000);
});
