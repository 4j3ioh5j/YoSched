import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import { MERGE_SETTINGS_DEFAULTS, type MergeSettings } from "../merge-settings";

// Card #1015 on a REAL Postgres (a private embedded server; never the live database), end to end
// through stageMerge and decidePending with a real file. A "yosched-only" cell (the file still holds
// the last agreed value; YoSched changed it since) follows Settings › File merge "Changed only in
// YoSched" (pickYoschedOnly) on the Show / FM path:
//   - "yosched" (default): Show does not stage it, says how many it kept, moves no agreed value;
//   - "ask": staged, but approving it needs the cell's explicit choice (conflictAck);
//   - "file": staged, approved like any change.
// Decide re-classes against the live cell and the agreed value NOW, so a cell staged under another
// setting, or one that became yosched-only after the Show, still needs the choice (fail closed: a
// cached page that sends no choice is refused, never a silent revert of YoSched's own edit).

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const RANGE = { start: "2027-01-04", end: "2027-01-05" };
const USER = { id: "u1", name: "The owner" };
// AB: D on 01-04 (the last agreed value), E on 01-05 (YoSched has nothing there: a first merge).
const FILE = new TextEncoder().encode("DATE,AB\n2027-01-04,D\n2027-01-05,E\n");
const settingsWith = (pickYoschedOnly: MergeSettings["pickYoschedOnly"]): MergeSettings => ({ ...MERGE_SETTINGS_DEFAULTS, pickYoschedOnly });

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
async function show(stageKey: string, settings: MergeSettings) {
  const base = { fileName: "Shared.csv", bytes: FILE, range: RANGE, fileId: "mf", settings };
  const { runReview } = await import("../merge-review-run");
  const { stageMerge } = await import("../merge-stage");
  return inSchedule(async () => {
    const r = await runReview(base);
    if (!r.ok) throw new Error(r.error);
    return stageMerge({ ...base, importKey: r.review.importKey as string, stageKey, newFileName: null, user: USER });
  });
}
type Pending = { id: string; importId: string; revision: string; class: string };
const pendingOn = async (stageKey: string, date: string): Promise<Pending | undefined> => (await q(
  `SELECT c.id, c."importId", c.revision, c.class FROM public.merge_pending_cells c JOIN public.merge_imports i ON i.id = c."importId"
   WHERE i."stageKey" = $1 AND c."staffId" = 's1' AND c.date = $2 AND c.status = 'pending'`, [stageKey, date])).rows[0];
const liveVersion = async (date: string) => {
  const r = (await q(`SELECT "updatedAt" FROM public.assignments WHERE "staffId" = 's1' AND date = $1`, [date])).rows[0];
  return r ? new Date(r.updatedAt).toISOString() : null;
};
const liveValue = async (date: string) => (await q(`SELECT "shiftTypeId" FROM public.assignments WHERE "staffId" = 's1' AND date = $1`, [date])).rows[0]?.shiftTypeId ?? null;
const agreedValue = async (date: string) => (await q(`SELECT value, revision FROM public.merge_baselines WHERE "fileId" = 'mf' AND "staffId" = 's1' AND date = $1`, [date])).rows[0];
async function approve(c: Pending, settings: MergeSettings, applyKey: string, conflictAck?: string[]) {
  const { decidePending } = await import("../merge-decide");
  const send = async (key: string, seenWarnings: string[]) => inSchedule(async () => decidePending({
    importId: c.importId, decisions: [{ cellId: c.id, revision: c.revision, action: "approve", version: await liveVersion("2027-01-04") }],
    ...(conflictAck ? { conflictAck } : {}), seenWarnings, applyKey: key, user: USER, settings,
  }));
  // As the page does: rule warnings it had not shown are confirmed once, then sent again (the
  // fixture has no work pattern, so the availability rule warns; the choice is checked before it).
  const r = await send(applyKey, []);
  const unseen = (r as { unseen?: string[] }).unseen;
  return unseen?.length ? send(`${applyKey}+seen`, unseen) : r;
}

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('s1', 'Ann Baker', 'AB', 'et', now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now())`);
  // Eligible for both, so an approval raises no rule warning (none is in question here).
  await q(`INSERT INTO staff_eligible_shifts (id, "staffId", "shiftTypeId") VALUES ('el1', 's1', 'd'), ('el2', 's1', 'e')`);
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
  await q(`DELETE FROM public.merge_baselines`);
  await q(`DELETE FROM public.merge_files`);
  await q(`DELETE FROM public.assignments`);
  await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now())`);
  // The file and YoSched last agreed on D for AB on 01-04; YoSched changed it to E since.
  await q(`INSERT INTO public.merge_baselines (id, "fileId", "staffId", date, value, revision, "updatedAt") VALUES ('b0', 'mf', 's1', '2027-01-04', 'd', 'r0', now())`);
  await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES ('a1', 's1', '2027-01-04', 'e', 'manual', now())`);
});

describe("card #1015: a cell changed only in YoSched on the Show / FM path (real database)", () => {
  it("default (Keep YoSched's): Show does not stage it, counts it, moves no agreed value; a replay says the same", async () => {
    const r = await show("k1", MERGE_SETTINGS_DEFAULTS);
    expect(r).toMatchObject({ ok: true, replay: false, pending: 1, keptYosched: 1 });
    expect(await pendingOn("k1", "2027-01-04")).toBeUndefined();
    expect(await pendingOn("k1", "2027-01-05")).toMatchObject({ class: "first-sync" });
    expect(await agreedValue("2027-01-04")).toMatchObject({ value: "d", revision: "r0" });
    expect(await liveValue("2027-01-04")).toBe("e");
    expect(await show("k1", MERGE_SETTINGS_DEFAULTS)).toMatchObject({ ok: true, replay: true, pending: 1, keptYosched: 1 });
  }, 60_000);

  it("default, and everything kept: the upload is stored closed, nothing to decide, and it still says how many it kept", async () => {
    await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES ('a2', 's1', '2027-01-05', 'e', 'manual', now())`);
    const r = await show("k1", MERGE_SETTINGS_DEFAULTS);
    expect(r).toMatchObject({ ok: true, importId: null, pending: 0, keptYosched: 1 });
    expect((await q(`SELECT "closedAt" IS NOT NULL AS closed, "keptYosched" FROM public.merge_imports WHERE "stageKey" = 'k1'`)).rows).toEqual([{ closed: true, keptYosched: 1 }]);
  }, 60_000);

  it("Ask each time: staged; approving it without the cell's choice is refused (409 needChoice), nothing written; with the choice it is written", async () => {
    const ask = settingsWith("ask");
    expect(await show("k1", ask)).toMatchObject({ ok: true, pending: 2, keptYosched: 0 });
    const c = (await pendingOn("k1", "2027-01-04"))!;
    expect(c).toMatchObject({ class: "yosched-only" });
    // What a cached page (or Approve all) sends: no choice.
    const refused = await approve(c, ask, "ap1");
    expect(refused).toMatchObject({ ok: false, status: 409, needChoice: [c.id] });
    expect((refused as { error: string }).error).toMatch(/YoSched changed/);
    expect(await liveValue("2027-01-04")).toBe("e");
    expect(await pendingOn("k1", "2027-01-04")).toMatchObject({ id: c.id, revision: c.revision });
    // The panel's "Take the file's" sends the cell's choice.
    expect(await approve(c, ask, "ap2", [c.id])).toMatchObject({ ok: true, approved: 1 });
    expect(await liveValue("2027-01-04")).toBe("d");
  }, 60_000);

  it("Take the file's: staged and approved like any change, no choice needed", async () => {
    const file = settingsWith("file");
    expect(await show("k1", file)).toMatchObject({ ok: true, pending: 2, keptYosched: 0 });
    const c = (await pendingOn("k1", "2027-01-04"))!;
    expect(await approve(c, file, "ap1")).toMatchObject({ ok: true, approved: 1 });
    expect(await liveValue("2027-01-04")).toBe("d");
  }, 60_000);

  it("staged under Take the file's, the setting back to Keep YoSched's at decide: refused without the choice (the setting NOW counts)", async () => {
    await show("k1", settingsWith("file"));
    const c = (await pendingOn("k1", "2027-01-04"))!;
    expect(await approve(c, MERGE_SETTINGS_DEFAULTS, "ap1")).toMatchObject({ ok: false, status: 409, needChoice: [c.id] });
    expect(await liveValue("2027-01-04")).toBe("e");
  }, 60_000);

  it("staged as a file-only change, but the agreed value moved to the file's since: re-classed yosched-only at decide, refused without the choice", async () => {
    // Agreed E (= YoSched now), the file says D: a change only the file made.
    await q(`UPDATE public.merge_baselines SET value = 'e' WHERE id = 'b0'`);
    await show("k1", MERGE_SETTINGS_DEFAULTS);
    const c = (await pendingOn("k1", "2027-01-04"))!;
    expect(c).toMatchObject({ class: "file-only" });
    // Another merge recorded D as agreed since: now the file holds the agreed value and only YoSched differs.
    await q(`UPDATE public.merge_baselines SET value = 'd', revision = 'later' WHERE id = 'b0'`);
    expect(await approve(c, MERGE_SETTINGS_DEFAULTS, "ap1")).toMatchObject({ ok: false, status: 409, needChoice: [c.id] });
    expect(await liveValue("2027-01-04")).toBe("e");
    expect(await approve(c, MERGE_SETTINGS_DEFAULTS, "ap2", [c.id])).toMatchObject({ ok: true, approved: 1 });
  }, 60_000);
});
