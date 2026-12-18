import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";
import { MERGE_SETTINGS_DEFAULTS, type MergeSettings } from "../merge-settings";
import type { Db } from "../backup/engine";
import type { Timeline, TimelineEvent } from "../merge-timeline";

// Card #1038 on a REAL Postgres (a private embedded server; never the live database): an import's "already agreed"
// count comes from its Show's own merge run, and pruning deletes runs older than historyDays while the import lives
// on. No run used to mean 0. The import now stores how many values its Show agreed (agreedAtShow): 0 means the Show
// wrote no run; more than 0 with the run gone means the count is unavailable (null). An import from before this
// card (NULL) is 0 only when its run provably could never have been pruned, else null.

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const USER = { id: "u1-secret-id", name: "The owner" };
const S: MergeSettings = { ...MERGE_SETTINGS_DEFAULTS, pickFirstSync: "file" };
const RANGE = { start: "2027-01-04", end: "2027-02-01" };
const FILE = new TextEncoder().encode("DATE,AB,CD\n2027-01-04,D,E\n2027-01-05,E,D\n2027-02-01,D,D\n");

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
async function timeline(month = "2027-01"): Promise<Timeline | null> {
  const { loadTimeline } = await import("../merge-timeline");
  const { prisma } = await import("@/lib/prisma");
  return inSchedule(() => prisma.$transaction((tx) => loadTimeline(tx, "mf", month), { isolationLevel: "RepeatableRead" }));
}
const imports = (t: Timeline | null) => (t?.events ?? []).filter((e): e is Extract<TimelineEvent, { kind: "import" }> => e.kind === "import");
async function show(stageKey: string) {
  const base = { fileName: "Shared.csv", bytes: FILE, range: RANGE, fileId: "mf", settings: S };
  const { runReview } = await import("../merge-review-run");
  const { stageMerge } = await import("../merge-stage");
  return inSchedule(async () => {
    const r = await runReview(base);
    if (!r.ok) throw new Error(r.error);
    const s = await stageMerge({ ...base, importKey: r.review.importKey as string, stageKey, newFileName: null, user: USER });
    if (!s.ok) throw new Error(JSON.stringify(s));
    return s;
  });
}
/** YoSched already holds the file's values: the Show agrees on 5 cells (4 in January, 1 in February). */
async function agreeingGrid() {
  for (const [id, s, d, v] of [["a1", "s1", "2027-01-04", "d"], ["a2", "s2", "2027-01-04", "e"], ["a3", "s1", "2027-01-05", "e"], ["a4", "s2", "2027-01-05", "d"], ["a5", "s1", "2027-02-01", "d"]]) {
    await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES ($1, $2, $3, $4, 'manual', now())`, [id, s, d, v]);
  }
}
const marker = async (stageKey: string) => (await q(`SELECT "agreedAtShow" FROM public.merge_imports WHERE "stageKey" = $1`, [stageKey])).rows[0]?.agreedAtShow;
/** Pruning, as commitMerge does it: the runs go, the imports stay. */
const pruneRuns = () => q(`DELETE FROM public.merge_runs`);
/** A run of another file created `hoursBefore` hours before the import (it survived every pruning so far). */
const olderRun = (stageKey: string, hoursBefore: number) => q(`INSERT INTO public.merge_runs (id, "fileId", "fileLabel", "userName", "fileName", "fileHash", "rangeStart", "rangeEnd", direction, counts, "createdAt")
  SELECT 'old-run', 'mf2', 'Other', 'The owner', 'o.csv', 'h', '2026-01-01', '2026-01-01', 'into-yosched', '{}'::jsonb, i."createdAt" - make_interval(hours => $2::int)
  FROM public.merge_imports i WHERE i."stageKey" = $1`, [stageKey, hoursBefore]);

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

describe("card #1038: a Show stores how many values it agreed", () => {
  it("a Show that agreed on nothing stores 0, writes no run, and still says 0 once older runs are pruned", async () => {
    await show("k1");
    expect(await marker("k1")).toBe(0);
    expect(Number((await q(`SELECT count(*) n FROM public.merge_runs`)).rows[0].n)).toBe(0);
    await pruneRuns();
    expect(imports(await timeline())[0]).toMatchObject({ agreed: 0 });
  }, 60_000);

  it("a Show that agreed stores the count; once its run is pruned the month's count is unavailable (null), not 0", async () => {
    await agreeingGrid();
    await show("k1");
    expect(await marker("k1")).toBe(5);
    expect(imports(await timeline())[0]).toMatchObject({ agreed: 4 });
    await pruneRuns();
    expect(imports(await timeline())[0].agreed).toBeNull();
    expect(imports(await timeline("2027-02"))[0].agreed).toBeNull();
  }, 60_000);

  it("a replay after the run is gone answers with the stored count", async () => {
    await agreeingGrid();
    const first = await show("k1");
    expect(first).toMatchObject({ replay: false, agreed: 5 });
    await pruneRuns();
    expect(await show("k1")).toMatchObject({ replay: true, agreed: 5 });
  }, 60_000);
});

describe("card #1038: an import from before the marker (NULL)", () => {
  it("with its run still there: the month's count, as before", async () => {
    await agreeingGrid();
    await show("k1");
    await q(`UPDATE public.merge_imports SET "agreedAtShow" = NULL`);
    expect(imports(await timeline())[0]).toMatchObject({ agreed: 4 });
  }, 60_000);

  it("no run, and a run older by a day or more survives: it was never pruned, so the Show agreed on nothing (0)", async () => {
    await show("k1");
    await q(`UPDATE public.merge_imports SET "agreedAtShow" = NULL`);
    await olderRun("k1", 25);
    expect(imports(await timeline())[0]).toMatchObject({ agreed: 0 });
  }, 60_000);

  it("no run, and no runs at all: unavailable", async () => {
    await show("k1");
    await q(`UPDATE public.merge_imports SET "agreedAtShow" = NULL`);
    expect(imports(await timeline())[0].agreed).toBeNull();
  }, 60_000);

  it("no run, and the oldest surviving run is less than a day older (or newer): unavailable", async () => {
    await show("k1");
    await q(`UPDATE public.merge_imports SET "agreedAtShow" = NULL`);
    await olderRun("k1", 12);
    expect(imports(await timeline())[0].agreed).toBeNull();
    await q(`UPDATE public.merge_runs SET "createdAt" = "createdAt" + interval '2 days'`);
    expect(imports(await timeline())[0].agreed).toBeNull();
  }, 60_000);
});

describe("card #1038: backups carry the marker", () => {
  const asDb = (): Db => ({
    query: async <T,>(sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rows as T[],
    exec: async (sql: string, ...params: unknown[]) => (await pg.admin.query(sql, params)).rowCount ?? 0,
  });
  const codec = { reveal: (s: string) => s, protect: (s: string) => s };
  const meta = { appVersion: "t", createdAt: "2027-01-01T00:00:00Z" };

  it("a backup round trip keeps agreedAtShow; a backup from before it (no such column) restores NULL", async () => {
    await agreeingGrid();
    await show("k1");
    const { readCatalog, appliedMigrations, buildPayload, replaceAll } = await import("../backup/engine");
    const { validatePayload } = await import("../backup/tables");
    const d = asDb();
    const cat = await readCatalog(d);
    const migs = await appliedMigrations(d);
    const payload = await buildPayload(d, cat, migs, codec, meta);
    expect(payload.tables.merge_imports).toEqual([expect.objectContaining({ stageKey: "k1", agreedAtShow: 5 })]);

    const restore = async (p: typeof payload) => {
      validatePayload(structuredClone(p), cat, migs);
      await q("BEGIN");
      try {
        await replaceAll(d, cat, p, codec, async () => {});
        await q("COMMIT");
      } catch (e) {
        await q("ROLLBACK");
        throw e;
      }
    };
    await q(`UPDATE public.merge_imports SET "agreedAtShow" = 99`);
    await restore(structuredClone(payload));
    expect(await marker("k1")).toBe(5);

    const old = structuredClone(payload);
    old.tables.merge_imports = old.tables.merge_imports.map(({ agreedAtShow: _drop, ...r }) => r);
    await restore(old);
    expect(await marker("k1")).toBeNull();
  }, 120_000);
});
