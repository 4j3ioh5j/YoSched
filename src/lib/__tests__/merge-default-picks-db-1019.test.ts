import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import { MERGE_SETTINGS_DEFAULTS, type MergeSettings, type MergePick } from "../merge-settings";
import { fileChangeMarks, type PendingView } from "../file-change-marks";
import { needsChoice } from "../file-change-decide";

// Card #1019 (the owner chose option A) on a REAL Postgres (a private embedded server; never the live
// database), end to end through stageMerge, loadPending and decidePending with a real file. Each of
// Settings › File import's default picks is honored on the Show / FM path, per kind of difference:
//   - Keep YoSched's: Show does not stage the cell, counts it (keptYosched), moves no agreed value;
//   - Ask each time: staged; approving it needs the cell's explicit choice (conflictAck), else 409
//     needChoice and nothing written;
//   - Take the file's: staged and approved without the choice (a both-sides conflict too).
// Decide reads the setting of ITS request, so a setting changed after the Show counts (fail closed).
// The FM view sends the CURRENT agreed value (review #7339 W), so the page asks where decide asks.
// (Changed only in YoSched: merge-yosched-only-db-1015.test.ts.)

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const RANGE = { start: "2027-01-04", end: "2027-01-06" };
const USER = { id: "u1", name: "The owner" };
// The file says D on all three days. YoSched has E on all three.
//   01-04: last agreed E          → changed only in the file ("file-only")
//   01-05: last agreed N          → changed on both sides ("conflict")
//   01-06: nothing agreed yet     → first merge ("first-sync")
const FILE = new TextEncoder().encode("DATE,AB\n2027-01-04,D\n2027-01-05,D\n2027-01-06,D\n");
const DAY_OF = { "file-only": "2027-01-04", conflict: "2027-01-05", "first-sync": "2027-01-06" } as const;
type Cls = keyof typeof DAY_OF;
const PICK_OF = { "file-only": "pickFileOnly", conflict: "pickConflict", "first-sync": "pickFirstSync" } as const;
// Every other row Take the file's, so only the row under test keeps or asks.
const settingsWith = (cls: Cls, pick: MergePick): MergeSettings => ({ ...MERGE_SETTINGS_DEFAULTS, pickYoschedOnly: "file", pickFileOnly: "file", pickConflict: "file", pickFirstSync: "file", [PICK_OF[cls]]: pick });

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
type Pending = { id: string; importId: string; revision: string; class: string; date: string };
const pendingOn = async (stageKey: string, date: string): Promise<Pending | undefined> => (await q(
  `SELECT c.id, c."importId", c.revision, c.class, to_char(c.date, 'YYYY-MM-DD') AS date FROM public.merge_pending_cells c JOIN public.merge_imports i ON i.id = c."importId"
   WHERE i."stageKey" = $1 AND c."staffId" = 's1' AND c.date = $2 AND c.status = 'pending'`, [stageKey, date])).rows[0];
const liveVersion = async (date: string) => {
  const r = (await q(`SELECT "updatedAt" FROM public.assignments WHERE "staffId" = 's1' AND date = $1`, [date])).rows[0];
  return r ? new Date(r.updatedAt).toISOString() : null;
};
const liveValue = async (date: string) => (await q(`SELECT "shiftTypeId" FROM public.assignments WHERE "staffId" = 's1' AND date = $1`, [date])).rows[0]?.shiftTypeId ?? null;
const agreedRow = async (date: string) => (await q(`SELECT value, revision FROM public.merge_baselines WHERE "fileId" = 'mf' AND "staffId" = 's1' AND date = $1`, [date])).rows[0];
async function approve(c: Pending, settings: MergeSettings, applyKey: string, conflictAck?: string[]) {
  const { decidePending } = await import("../merge-decide");
  const send = async (key: string, seenWarnings: string[]) => inSchedule(async () => decidePending({
    importId: c.importId, decisions: [{ cellId: c.id, revision: c.revision, action: "approve", version: await liveVersion(c.date) }],
    ...(conflictAck ? { conflictAck } : {}), seenWarnings, applyKey: key, user: USER, settings,
  }));
  // As the page does: rule warnings it had not shown are confirmed once, then sent again.
  const r = await send(applyKey, []);
  const unseen = (r as { unseen?: string[] }).unseen;
  return unseen?.length ? send(`${applyKey}+seen`, unseen) : r;
}
async function pendingView(): Promise<PendingView> {
  const { prisma } = await import("@/lib/prisma");
  const { loadPending } = await import("../merge-pending");
  return inSchedule(() => prisma.$transaction((tx) => loadPending(tx, RANGE), { isolationLevel: "RepeatableRead" }));
}

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('s1', 'Ann Baker', 'AB', 'et', now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now()), ('n', 'Night', 'N', 8, now())`);
  await q(`INSERT INTO staff_eligible_shifts (id, "staffId", "shiftTypeId") VALUES ('el1', 's1', 'd'), ('el2', 's1', 'e'), ('el3', 's1', 'n')`);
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
  await q(`INSERT INTO public.merge_baselines (id, "fileId", "staffId", date, value, revision, "updatedAt") VALUES
    ('b4', 'mf', 's1', '2027-01-04', 'e', 'r4', now()), ('b5', 'mf', 's1', '2027-01-05', 'n', 'r5', now())`);
  await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES
    ('a4', 's1', '2027-01-04', 'e', 'manual', now()), ('a5', 's1', '2027-01-05', 'e', 'manual', now()), ('a6', 's1', '2027-01-06', 'e', 'manual', now())`);
});

describe("card #1019: every default pick on the Show / FM path (real database)", () => {
  for (const cls of Object.keys(DAY_OF) as Cls[]) {
    const date = DAY_OF[cls];
    describe(cls, () => {
      it("Keep YoSched's: Show does not stage it, counts it, moves no agreed value; a replay says the same", async () => {
        const s = settingsWith(cls, "yosched");
        const before = await agreedRow(date);
        expect(await show("k1", s)).toMatchObject({ ok: true, replay: false, pending: 2, keptYosched: 1 });
        expect(await pendingOn("k1", date)).toBeUndefined();
        expect(await agreedRow(date)).toEqual(before);
        expect(await liveValue(date)).toBe("e");
        expect(await show("k1", s)).toMatchObject({ ok: true, replay: true, pending: 2, keptYosched: 1 });
      }, 60_000);

      it("Ask each time: staged; approving it without the cell's choice is refused (409 needChoice), nothing written; with the choice it is written", async () => {
        const s = settingsWith(cls, "ask");
        expect(await show("k1", s)).toMatchObject({ ok: true, pending: 3, keptYosched: 0 });
        const c = (await pendingOn("k1", date))!;
        expect(c).toMatchObject({ class: cls });
        const refused = await approve(c, s, "ap1");
        expect(refused).toMatchObject({ ok: false, status: 409, needChoice: [c.id] });
        expect((refused as { error: string }).error).toMatch(cls === "conflict" ? /both changed/ : /Settings › File import ask/);
        expect(await liveValue(date)).toBe("e");
        expect(await pendingOn("k1", date)).toMatchObject({ id: c.id, revision: c.revision });
        expect(await approve(c, s, "ap2", [c.id])).toMatchObject({ ok: true, approved: 1 });
        expect(await liveValue(date)).toBe("d");
      }, 60_000);

      it("Take the file's: staged and approved without the choice", async () => {
        const s = settingsWith(cls, "file");
        expect(await show("k1", s)).toMatchObject({ ok: true, pending: 3, keptYosched: 0 });
        const c = (await pendingOn("k1", date))!;
        expect(await approve(c, s, "ap1")).toMatchObject({ ok: true, approved: 1 });
        expect(await liveValue(date)).toBe("d");
      }, 60_000);

      it("staged under Take the file's, the setting changed before Approve: Ask or Keep YoSched's refuse without the choice (the setting NOW counts)", async () => {
        await show("k1", settingsWith(cls, "file"));
        const c = (await pendingOn("k1", date))!;
        expect(await approve(c, settingsWith(cls, "ask"), "ap1")).toMatchObject({ ok: false, status: 409, needChoice: [c.id] });
        expect(await approve(c, settingsWith(cls, "yosched"), "ap2")).toMatchObject({ ok: false, status: 409, needChoice: [c.id] });
        expect(await liveValue(date)).toBe("e");
      }, 60_000);
    });
  }

  it("the default settings: first merges and conflicts ask, changes only in the file go", async () => {
    const s = MERGE_SETTINGS_DEFAULTS; // yosched | file | ask | ask
    expect(await show("k1", s)).toMatchObject({ ok: true, pending: 3, keptYosched: 0 });
    const fo = (await pendingOn("k1", DAY_OF["file-only"]))!;
    const cf = (await pendingOn("k1", DAY_OF.conflict))!;
    const fs = (await pendingOn("k1", DAY_OF["first-sync"]))!;
    expect(await approve(fs, s, "ap1")).toMatchObject({ ok: false, status: 409, needChoice: [fs.id] });
    expect(await approve(cf, s, "ap2")).toMatchObject({ ok: false, status: 409, needChoice: [cf.id] });
    expect(await approve(fo, s, "ap3")).toMatchObject({ ok: true, approved: 1 });
  }, 60_000);
});

describe("card #1019 (review #7339 W): the FM view sends the agreed value as it is NOW", () => {
  const asksAll = (o: Partial<Record<"yoschedOnly" | "fileOnly" | "conflict" | "firstSync", boolean>>) => ({ yoschedOnly: false, fileOnly: false, conflict: false, firstSync: false, ...o });
  const markOf = (v: PendingView, date: string, asks: ReturnType<typeof asksAll>) =>
    fileChangeMarks({ ...v, asks } as PendingView, (id) => id.toUpperCase(), () => "e").get(`s1:${date}`)!;

  it("the agreed value moved after the Show (no schedule change): the view, the page's choice and decide follow it", async () => {
    // Conflicts ask; changes only in the file go.
    const s = { ...settingsWith("file-only", "file"), pickConflict: "ask" as const };
    await show("k1", s);
    const c = (await pendingOn("k1", DAY_OF["file-only"]))!;
    expect(c).toMatchObject({ class: "file-only" });
    // Another merge (export confirmation, an Undo) recorded N as agreed since: now both sides differ from it.
    await q(`UPDATE public.merge_baselines SET value = 'n', revision = 'later' WHERE id = 'b4'`);
    const v = await pendingView();
    const cell = v.cells.find((x) => x.id === c.id)!;
    expect(cell).toMatchObject({ baselineKnown: true, baseline: "n", class: "file-only" });
    expect(needsChoice(markOf(v, DAY_OF["file-only"], asksAll({ conflict: true })), "e", "approve")).toBe(true);
    expect(await approve(c, s, "ap1")).toMatchObject({ ok: false, status: 409, needChoice: [c.id] });
    // The agreed value forgotten: a first merge now (Take the file's there): the page and decide approve.
    await q(`DELETE FROM public.merge_baselines WHERE id = 'b4'`);
    const v2 = await pendingView();
    expect(v2.cells.find((x) => x.id === c.id)).toMatchObject({ baselineKnown: false, baseline: null });
    expect(needsChoice(markOf(v2, DAY_OF["file-only"], asksAll({ conflict: true })), "e", "approve")).toBe(false);
    expect(await approve(c, s, "ap2")).toMatchObject({ ok: true, approved: 1 });
  }, 60_000);

  it("the agreed value of another file is never this cell's", async () => {
    await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf2', 'Other', now())`);
    await q(`INSERT INTO public.merge_baselines (id, "fileId", "staffId", date, value, revision, "updatedAt") VALUES ('o6', 'mf2', 's1', '2027-01-06', 'n', 'ro', now())`);
    await show("k1", settingsWith("first-sync", "ask"));
    const v = await pendingView();
    expect(v.cells.find((x) => x.date === DAY_OF["first-sync"])).toMatchObject({ baselineKnown: false, baseline: null });
  }, 60_000);
});
