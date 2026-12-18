import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1034 on a REAL Postgres (a private embedded server; never the live database): the merge writers and readers
// that built one OR branch per person-day (2 bind parameters each) passed Postgres's parameter limit (Prisma P2029)
// on a full year × 50 people. They now read a box (staff × date span) and keep the exact keys (merge-keyed.ts), and
// write in chunks. Review #7485 WARNING: sparse sets with an unselected cell INSIDE the box prove the exact-key filter.

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const USER = { id: "u1", name: "The owner" };
const STAFF = Array.from({ length: 50 }, (_, i) => `sx${String(i + 1).padStart(2, "0")}`);
const DAYS = Array.from({ length: 365 }, (_, i) => new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10));
const asDate = (s: string) => new Date(`${s}T00:00:00Z`);

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
async function inTx<T>(fn: (tx: Parameters<Parameters<typeof import("@/lib/prisma")["prisma"]["$transaction"]>[0]>[0]) => Promise<T>): Promise<T> {
  const { prisma } = await import("@/lib/prisma");
  return inSchedule(() => prisma.$transaction((tx) => fn(tx), { timeout: 120_000, maxWait: 30_000 }));
}
/** A commit of agreed values only (a Show where the file and YoSched agree everywhere). */
async function commitAgreed(agreed: { staffId: string; date: string; value: string | null }[], baselines: { staffId: string; date: Date; value: string | null; revision: string | null }[] = []) {
  const { commitMerge } = await import("../merge-apply");
  return inTx((tx) => commitMerge(tx, {
    file: { id: "mf", name: "Shared" }, newFileName: null, label: "Shared", user: USER, fileName: "Shared.xlsx", fileHash: "h",
    range: { start: DAYS[0], end: DAYS[DAYS.length - 1] }, direction: "into-yosched", applyKey: crypto.randomUUID(),
    writes: [], live: new Map(), warnings: new Map(), seenWarnings: [], agreed, baselines, rejects: [], historyDays: 365,
  }));
}
const count = async (sql: string, p: unknown[] = []) => Number((await q(sql, p)).rows[0].n);

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  for (const s of STAFF) await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ($1, $1, upper($1), 'et', now())`, [s]);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now())`);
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
  await q(`DELETE FROM public.merge_rejections`);
  await q(`DELETE FROM public.merge_baselines`);
  await q(`DELETE FROM public.merge_files`);
  await q(`DELETE FROM public.assignments`);
  await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now())`);
});

describe("card #1034: a full year × 50 people (no query parameter per cell)", () => {
  it("a Show where everything agrees records 18,250 agreed values, replacing the old ones", async () => {
    // An old agreement on every cell (it must be replaced, not duplicated).
    await q(`INSERT INTO public.merge_baselines (id, "fileId", "staffId", date, value, revision, "updatedAt")
             SELECT gen_random_uuid()::text, 'mf', s, d::date, 'e', 'r0', now() FROM unnest($1::text[]) s, unnest($2::text[]) d`, [STAFF, DAYS]);
    const agreed = STAFF.flatMap((s) => DAYS.map((d) => ({ staffId: s, date: d, value: "d" })));
    const baselines = agreed.map((a) => ({ staffId: a.staffId, date: asDate(a.date), value: "e", revision: "r0" }));
    const { runId } = await commitAgreed(agreed, baselines);
    expect(await count(`SELECT count(*) n FROM public.merge_baselines WHERE "fileId" = 'mf'`)).toBe(18_250);
    expect(await count(`SELECT count(*) n FROM public.merge_baselines WHERE "fileId" = 'mf' AND value = 'd' AND revision = $1`, [runId])).toBe(18_250);
    expect(await count(`SELECT count(*) n FROM public.merge_run_baselines WHERE "runId" = $1 AND existed AND before = 'e'`, [runId])).toBe(18_250);
  }, 120_000);

  it("sparse: an agreed value inside the box but outside the set is left alone (exact keys, not the box)", async () => {
    // The set: every person on the first and last day only. Every day between is inside the box and outside the set.
    const inner = DAYS[100];
    await q(`INSERT INTO public.merge_baselines (id, "fileId", "staffId", date, value, revision, "updatedAt") VALUES ('keep', 'mf', $1, $2, 'e', 'r0', now())`, [STAFF[7], inner]);
    const agreed = STAFF.flatMap((s) => [DAYS[0], DAYS[364]].map((d) => ({ staffId: s, date: d, value: "d" })));
    const { runId } = await commitAgreed(agreed);
    expect((await q(`SELECT value, revision FROM public.merge_baselines WHERE id = 'keep'`)).rows).toEqual([{ value: "e", revision: "r0" }]);
    expect(await count(`SELECT count(*) n FROM public.merge_baselines WHERE revision = $1`, [runId])).toBe(100);
  }, 120_000);

  it("clearing rejections over the full year tombstones exactly the live ones in the set; one inside the box but outside it stays", async () => {
    const live = [[STAFF[0], DAYS[0]], [STAFF[49], DAYS[364]], [STAFF[20], DAYS[180]]];
    for (const [s, d] of live) {
      await q(`INSERT INTO public.merge_rejections (id, "fileId", "staffId", date, "proposalKey", "yoschedValue", cleared, revision, "runId", "updatedAt")
               VALUES (gen_random_uuid()::text, 'mf', $1, $2, 'k', 'd', false, 'r0', NULL, now())`, [s, d]);
    }
    // The full year, minus one cell that holds a live rejection: inside the box, outside the set.
    const agreed = STAFF.flatMap((s) => DAYS.map((d) => ({ staffId: s, date: d, value: "d" }))).filter((a) => !(a.staffId === STAFF[20] && a.date === DAYS[180]));
    const { runId } = await commitAgreed(agreed);
    expect(await count(`SELECT count(*) n FROM public.merge_rejections WHERE cleared AND revision = $1`, [runId])).toBe(2);
    expect((await q(`SELECT cleared FROM public.merge_rejections WHERE "staffId" = $1 AND date = $2`, [STAFF[20], DAYS[180]])).rows).toEqual([{ cleared: false }]);
    expect(await count(`SELECT count(*) n FROM public.merge_run_rejections WHERE "runId" = $1`, [runId])).toBe(2);
  }, 120_000);

  it("Undo of a run with 18,250 cells restores them all; a cell inside the box but outside the run is not touched", async () => {
    const runId = "run-big";
    await q(`INSERT INTO public.merge_runs (id, "fileId", "fileLabel", "userId", "userName", "fileName", "fileHash", "rangeStart", "rangeEnd", direction, counts, "createdAt")
             VALUES ($1, 'mf', 'Shared', 'u1', 'The owner', 'Shared.xlsx', 'h', $2, $3, 'into-yosched', '{}'::jsonb, now())`, [runId, DAYS[0], DAYS[364]]);
    // The run placed D everywhere except one cell (the hole): before = empty.
    const hole = [STAFF[3], DAYS[200]];
    await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt")
             SELECT gen_random_uuid()::text, s, d::date, 'd', 'imported', '2027-01-01 00:00:00' FROM unnest($1::text[]) s, unnest($2::text[]) d`, [STAFF, DAYS]);
    // The run's "after" is each cell's whole state as the run left it (Undo compares every field).
    await q(`INSERT INTO public.merge_run_cells (id, "runId", "staffId", date, after)
             SELECT gen_random_uuid()::text, $1, a."staffId", a.date, jsonb_build_object('shiftTypeId', a."shiftTypeId", 'isLocked', a."isLocked", 'source', a.source,
               'autoMonth', a."autoMonth", 'autoShiftTypeId', a."autoShiftTypeId", 'notes', a.notes, 'updatedBy', a."updatedBy", 'updatedAt', '2027-01-01T00:00:00.000Z')
             FROM public.assignments a WHERE NOT (a."staffId" = $2 AND a.date = $3::date)`, [runId, hole[0], hole[1]]);
    const { undoMerge } = await import("../merge-undo");
    const r = await inSchedule(() => undoMerge(runId, { id: "u1" }));
    expect(r).toMatchObject({ ok: true });
    expect(await count(`SELECT count(*) n FROM public.assignments`)).toBe(1);
    expect((await q(`SELECT "staffId", to_char(date, 'YYYY-MM-DD') d FROM public.assignments`)).rows).toEqual([{ staffId: hole[0], d: hole[1] }]);
  }, 120_000);

  it("decide at DECIDE_MAX: a rival inside the set is found; a rival file pending only inside the box (outside the set) is never locked", async () => {
    const { DECIDE_MAX, decidePending } = await import("../merge-decide");
    const { MERGE_SETTINGS_DEFAULTS } = await import("../merge-settings");
    const days = Array.from({ length: DECIDE_MAX / STAFF.length }, (_, i) => DAYS[i * 36]); // 10 days spread over the year
    expect(days).not.toContain(DAYS[100]);
    await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf2', 'Rival', now()), ('mf3', 'Neighbor', now())`);
    const mkImport = (id: string, fileId: string) => q(`INSERT INTO public.merge_imports (id, "fileId", "fileName", "fileHash", "importKey", "rangeStart", "rangeEnd", "userName", generation, "stageKey")
      VALUES ($1, $2, 'x.xlsx', 'h', $1, $3, $4, 'The owner', 0, $1)`, [id, fileId, DAYS[0], DAYS[364]]);
    await mkImport("impA", "mf");
    await mkImport("impB", "mf2");
    await mkImport("impC", "mf3");
    const pend = (importId: string, staff: string[], ds: string[], key: string) => q(`INSERT INTO public.merge_pending_cells (id, "importId", "staffId", date, class, proposal, "proposalKey", "baselineKnown", "dedIds", revision)
      SELECT $1 || '-' || s || '-' || d, $1, s, d::date, 'first-sync', jsonb_build_object('kind', 'shift', 'id', $4::text), $4, false, '{}', 'r0'
      FROM unnest($2::text[]) s, unnest($3::text[]) d`, [importId, staff, ds, key]);
    await pend("impA", STAFF, days, "d");
    await pend("impB", [STAFF[0]], [days[0]], "e"); // a rival on a decided cell
    await pend("impC", [STAFF[7]], [DAYS[100]], "e"); // inside the box (that person, between the days), outside the set
    const decisions = STAFF.flatMap((s) => days.map((d) => ({ cellId: `impA-${s}-${d}`, revision: "r0", action: "approve" as const, version: null })));
    expect(decisions).toHaveLength(DECIDE_MAX);
    // Hold the neighbor file's row: a decide that locked it would wait here.
    await q(`BEGIN`);
    await q(`SELECT id FROM public.merge_files WHERE id = 'mf3' FOR UPDATE`);
    let settled = false;
    const run = inSchedule(() => decidePending({ importId: "impA", decisions, seenWarnings: [], applyKey: crypto.randomUUID(), user: USER, settings: MERGE_SETTINGS_DEFAULTS }))
      .finally(() => { settled = true; });
    try {
      await Promise.race([run, new Promise((r) => setTimeout(r, 20_000))]);
      expect(settled).toBe(true);
    } finally {
      await q(`ROLLBACK`);
    }
    const r = await run;
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect((r as { competitors?: unknown[] }).competitors).toEqual([{ importId: "impB", cellId: `impB-${STAFF[0]}-${days[0]}`, proposalKey: "e", revision: "r0" }]);
  }, 120_000);
});

describe("card #1034: no OR branch per cell remains in the merge readers and writers", () => {
  it.each(["merge-apply.ts", "merge-rejections.ts", "merge-decide.ts", "merge-undo.ts"])("%s", (f) => {
    const src = readFileSync(join(__dirname, "..", f), "utf8");
    expect(src).not.toMatch(/OR:\s*[\w.]+\.map\(/);
  });
});
