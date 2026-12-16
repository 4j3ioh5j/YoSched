import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";
import { MERGE_SETTINGS_DEFAULTS, readLimitsFrom } from "../merge-settings";

// Card #1022 W2 (review #7287) on a REAL Postgres (a private embedded server; never the live
// database). A file's remembered answer "this column is person X" (merge_file_columns, target kind
// staff) outranks the name pairings. So every writer that changes what a name text means (the
// Pairings dialog: move, Remove, Don't import; Settings › File merge other names) also forgets
// that text's remembered person answer in every file, under the name lock. A Show that remembers a
// person answer takes the same lock (after its file lock), so the two never interleave (review #7293).

const st = vi.hoisted(() => ({ perms: ["settings:view", "settings:edit"] as string[] }));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async (p?: string) =>
    p === undefined || st.perms.includes(p)
      ? { error: null, session: { user: { id: "u" } }, userId: "u", permissions: st.perms, staffId: null, loginId: "l1", actor: { loginId: "l1", sv: 0, ep: "e" } }
      : { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) },
}));

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const req = (body: unknown) => ({ json: async () => body }) as unknown as NextRequest;
const RANGE = { start: "2027-01-04", end: "2027-01-05" };
const USER = { id: "u1", name: "The owner" };
const csv = (s: string) => new TextEncoder().encode(s);
// JDOE matches nobody by itself (and no column is Ann's or Cy's by initials, so either may own it).
const FILE = "DATE,JDOE,ICU COL\n2027-01-04,E,AB\n2027-01-05,D,\n";

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
async function pairing(body: unknown) {
  const { PUT } = await import("@/app/api/settings/file-merge/pairing/route");
  return inSchedule(() => PUT(req(body)));
}
async function nameList(body: unknown) {
  const { PUT } = await import("@/app/api/settings/file-merge/aliases/route");
  return inSchedule(() => PUT(req(body)));
}
const base = (fileId: string, columns?: Record<string, unknown>) => ({ fileName: "Shared.csv", bytes: csv(FILE), range: RANGE, fileId, settings: MERGE_SETTINGS_DEFAULTS, columns });
let keyN = 0;
async function show(fileId: string, columns: Record<string, unknown>) {
  const { runReview } = await import("../merge-review-run");
  const rv = await inSchedule(() => runReview({ ...base(fileId, columns), mayRemember: true }));
  if (!rv.ok) throw new Error(rv.error);
  const { stageMerge } = await import("../merge-stage");
  return inSchedule(() => stageMerge({ ...base(fileId, columns), importKey: (rv.review as { importKey: string }).importKey, stageKey: `k${++keyN}`, newFileName: null, user: USER, mayRemember: true }));
}
/** The column targets a fresh review of the file reads (no answers of its own). */
async function targetsNow(fileId: string) {
  const { loadMergeData, computeReview } = await import("../merge-review-run");
  const { readScheduleFile } = await import("../merge-file-read");
  const read = await readScheduleFile("Shared.csv", csv(FILE), readLimitsFrom(MERGE_SETTINGS_DEFAULTS));
  if (!read.ok) throw new Error(read.error);
  const c = await inSchedule(async () => {
    const { prisma } = await import("@/lib/prisma");
    const snap = await prisma.$transaction((tx) => loadMergeData(tx, { range: RANGE, fileId }, []));
    return computeReview(base(fileId), read.sheets, "h", snap, { defaults: true });
  });
  if (!c.ok) throw new Error(c.error);
  return Object.fromEntries(c.match.sheets[0].columns.map((x) => [x.header, x.target]));
}
let rowN = 0;
const remember = (fileId: string, normalized: string, target: unknown, role = "column") =>
  q(`INSERT INTO public.merge_file_columns (id, "fileId", role, header, normalized, target, "updatedAt") VALUES ($1, $2, $3, $4, $4, $5, now())`, [`r${++rowN}`, fileId, role, normalized, JSON.stringify(target)]);
const memory = async () => (await q(`SELECT "fileId", role, normalized, target FROM public.merge_file_columns ORDER BY "fileId", role, normalized`)).rows
  .map((r) => `${r.fileId} ${r.role} ${r.normalized} ${r.target.kind ?? ""}${r.target.staffId ?? r.target.shiftTypeId ?? r.target.nth ?? ""}`);
async function holdNameLock() {
  const c = pg.newClient();
  await c.connect();
  await c.query(`SET search_path = public`);
  await c.query("BEGIN");
  await c.query(`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || $1::text || ':' || ''::text, 0))`, ["merge-aliases"]);
  return c;
}
const settle = (p: Promise<unknown>, ms: number) => Promise.race([p.then(() => "done"), new Promise((r) => setTimeout(() => r("waiting"), ms))]);
/** Waits until some connection is queued on an advisory lock (so "still waiting" means the lock). */
const lockWaiters = async () => Number((await q(`SELECT count(*) AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)).rows[0].n);
const untilQueued = () => vi.waitFor(async () => { if (await lockWaiters() === 0) throw new Error("no one waits yet"); }, { timeout: 30_000, interval: 50 });

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`SET search_path = public`);
  await q(`INSERT INTO employment_types (id, name, "updatedAt") VALUES ('et', 'Full time', now())`);
  await q(`INSERT INTO staff (id, name, initials, "employmentTypeId", "updatedAt") VALUES ('s1', 'Ann Baker', 'AB', 'et', now()), ('s2', 'Cy Dunn', 'CD', 'et', now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('d', 'Day', 'D', 8, now()), ('e', 'Evening', 'E', 8, now())`);
  await q(`INSERT INTO shift_types (id, name, code, "defaultHours", "dedicatedColumn", "updatedAt") VALUES ('icu', 'ICU', 'ICU', 8, true, now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);
beforeEach(async () => {
  st.perms = ["settings:view", "settings:edit"];
  await q(`DELETE FROM public.merge_imports`);
  await q(`DELETE FROM public.merge_staff_aliases`);
  await q(`DELETE FROM public.merge_skip_texts`);
  await q(`DELETE FROM public.merge_files`);
  await q(`INSERT INTO public.merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now()), ('mf2', 'Other', now())`);
});

describe("card #1022 W2: Pairings forget a file's remembered person answer for that name", () => {
  it("a move forgets the text's person answer in every file; other headers, other kinds and the date stay", async () => {
    expect((await pairing({ kind: "name", text: "Jdoe", to: "s1", expect: null })).status).toBe(200);
    await remember("mf", "JDOE", { kind: "staff", staffId: "s1" });
    await remember("mf2", "JDOE", { kind: "staff", staffId: "s1" });
    await remember("mf", "ZED", { kind: "staff", staffId: "s1" });
    await remember("mf", "ICU COL", { kind: "ded", shiftTypeId: "icu" });
    await remember("mf", "DATE", { nth: 1 }, "date");
    expect((await pairing({ kind: "name", text: "JDOE", to: "s2", expect: "s1" })).status).toBe(200);
    expect(await memory()).toEqual(["mf column ICU COL dedicu", "mf column ZED staffs1", "mf date DATE 1"]);
  }, 60_000);

  it("Remove and Don't import forget it too; a no-op forgets nothing", async () => {
    expect((await pairing({ kind: "name", text: "JDOE", to: "s1", expect: null })).status).toBe(200);
    await remember("mf", "JDOE", { kind: "staff", staffId: "s2" });
    expect((await pairing({ kind: "name", text: "JDOE", to: "s1", expect: "s1" })).status).toBe(200); // already so
    expect(await memory()).toEqual(["mf column JDOE staffs2"]);
    expect((await pairing({ kind: "name", text: "JDOE", to: null, expect: "s1" })).status).toBe(200);
    expect(await memory()).toEqual([]);
    await remember("mf", "JDOE", { kind: "staff", staffId: "s2" });
    expect((await pairing({ kind: "name", text: "jdoe", to: "!skip", expect: null })).status).toBe(200);
    expect(await memory()).toEqual([]);
  }, 60_000);

  it("a refused or stale pairing forgets nothing (rolled back); a Don't import column answer is not a person and stays", async () => {
    await remember("mf", "JDOE", { kind: "staff", staffId: "s1" });
    await remember("mf", "AB", { kind: "staff", staffId: "s1" });
    await remember("mf2", "JDOE", { kind: "ignore" });
    expect((await pairing({ kind: "name", text: "JDOE", to: "s2", expect: "s1" })).status).toBe(409);
    expect((await pairing({ kind: "name", text: "AB", to: "s2", expect: null })).status).toBe(400);
    expect(await memory()).toEqual(["mf column AB staffs1", "mf column JDOE staffs1", "mf2 column JDOE ignore"]);
    expect((await pairing({ kind: "name", text: "JDOE", to: "s2", expect: null })).status).toBe(200);
    expect(await memory()).toEqual(["mf column AB staffs1", "mf2 column JDOE ignore"]);
  }, 60_000);

  it("Settings › File merge other names: a text added or removed is forgotten; an unchanged one stays", async () => {
    expect((await nameList({ staffId: "s2", aliases: ["KEEP"], aliasesAtLoad: [] })).status).toBe(200);
    await remember("mf", "JDOE", { kind: "staff", staffId: "s1" });
    await remember("mf", "KEEP", { kind: "staff", staffId: "s1" });
    await remember("mf", "ZED", { kind: "staff", staffId: "s1" });
    expect((await nameList({ staffId: "s2", aliases: ["KEEP", "Jdoe"], aliasesAtLoad: ["KEEP"] })).status).toBe(200);
    expect(await memory()).toEqual(["mf column KEEP staffs1", "mf column ZED staffs1"]);
    await remember("mf", "JDOE", { kind: "staff", staffId: "s1" });
    expect((await nameList({ staffId: "s2", aliases: ["Jdoe"], aliasesAtLoad: ["Jdoe", "KEEP"] })).status).toBe(200);
    expect(await memory()).toEqual(["mf column JDOE staffs1", "mf column ZED staffs1"]);
    // A stale list save forgets nothing.
    expect((await nameList({ staffId: "s2", aliases: [], aliasesAtLoad: ["KEEP"] })).status).toBe(409);
    expect(await memory()).toEqual(["mf column JDOE staffs1", "mf column ZED staffs1"]);
  }, 60_000);

  it("end to end: a Show remembers JDOE as Ann; Pairings moves JDOE to Cy; the next review reads the column as Cy", async () => {
    expect(await show("mf", { JDOE: { kind: "staff", staffId: "s1" }, "ICU COL": { kind: "ded", shiftTypeId: "icu" } })).toMatchObject({ ok: true });
    expect(await memory()).toEqual(["mf column ICU COL dedicu", "mf column JDOE staffs1"]);
    expect((await targetsNow("mf")).JDOE).toEqual({ kind: "staff", staffId: "s1" });
    expect((await pairing({ kind: "name", text: "JDOE", to: "s2", expect: null })).status).toBe(200);
    expect(await memory()).toEqual(["mf column ICU COL dedicu"]);
    expect((await targetsNow("mf")).JDOE).toEqual({ kind: "staff", staffId: "s2" });
  }, 60_000);
});

describe("card #1022 W2: Pairings and a Show never interleave (review #7293)", () => {
  it("Pairings waits for the name lock and forgets a person answer committed while it waited", async () => {
    expect((await pairing({ kind: "name", text: "JDOE", to: "s1", expect: null })).status).toBe(200);
    // Another connection does what a Show does: name lock, then the person answer, not yet committed.
    const held = await holdNameLock();
    const p = pairing({ kind: "name", text: "JDOE", to: "s2", expect: "s1" });
    try {
      await held.query(`INSERT INTO merge_file_columns (id, "fileId", role, header, normalized, target, "updatedAt") VALUES ('x1', 'mf', 'column', 'JDOE', 'JDOE', '{"kind":"staff","staffId":"s1"}', now())`);
      await untilQueued();
      expect(await settle(p, 300)).toBe("waiting");
      await held.query("COMMIT");
    } finally {
      await held.end();
    }
    expect((await p).status).toBe(200);
    expect(await memory()).toEqual([]);
  }, 60_000);

  it("a Show remembering a person answer waits for the name lock; one with no person answer does not", async () => {
    const held = await holdNameLock();
    let p: Promise<unknown> | null = null;
    try {
      expect(await show("mf2", { JDOE: { kind: "ignore" }, "ICU COL": { kind: "ded", shiftTypeId: "icu" } })).toMatchObject({ ok: true });
      expect(await lockWaiters()).toBe(0);
      p = show("mf", { JDOE: { kind: "staff", staffId: "s1" } });
      await untilQueued();
      expect(await settle(p, 300)).toBe("waiting");
      await held.query("COMMIT");
    } finally {
      await held.end();
    }
    expect(await p).toMatchObject({ ok: true });
    expect(await memory()).toEqual(["mf column JDOE staffs1", "mf2 column ICU COL dedicu", "mf2 column JDOE ignore"]);
  }, 60_000);
});
