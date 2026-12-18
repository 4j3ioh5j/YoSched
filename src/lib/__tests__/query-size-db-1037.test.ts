import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1037 on a REAL Postgres (a private embedded server; never the live database): four more assignment reads built
// one OR branch per cell (2 bind parameters each) and passed Postgres's parameter limit (Prisma P2029) at ~16k cells.
// Roster paste had no cell cap at all (200 dates × any number of staff). Each read now asks for a box (staff × date
// span) and keeps the exact keys (merge-keyed.ts, as card 1034), and roster paste caps its involved cells at 2000 (413).

const hoisted = vi.hoisted(() => ({
  decide: null as null | ((...a: unknown[]) => unknown),
}));

vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, userId: "u1", permissions: ["schedule:edit", "schedule:auto", "requests:view"], staffId: null, session: { user: { id: "u1" } } }),
}));
// No pay periods: the covering range is the request's own span.
vi.mock("@/lib/pay-periods-server", () => ({ getPayPeriods: async () => [] }));
// The real input builder reads ~20 tables; these tests are about the assignment reads around it, so it returns a
// minimal input over the asked range (staff + dates), read through nothing.
vi.mock("@/lib/build-auto-schedule-input", async (importOriginal) => {
  const real = await importOriginal<typeof import("../build-auto-schedule-input")>();
  return {
    ...real,
    buildAutoScheduleInput: async (startDate: string, endDate: string) => {
      const dates: string[] = [];
      for (let d = new Date(`${startDate}T00:00:00Z`); d <= new Date(`${endDate}T00:00:00Z`); d = new Date(d.getTime() + 86_400_000)) dates.push(d.toISOString().slice(0, 10));
      return {
        dates,
        staff: Array.from({ length: 50 }, (_, i) => ({ id: `sx${String(i + 1).padStart(2, "0")}`, initials: `S${i + 1}`, shiftMinimumTargets: [] })),
        shiftTypes: [], existingAssignments: [], payPeriods: [], holidays: [], desirabilityWeights: [], standingCommitments: [], staffOverrides: [],
        dayPreferences: [], historicalAssignments: [], staffingRequirements: [], equityFactors: [], followRules: [], scheduleRequests: [],
        schedulingPreferences: { prefer3DayWeekends: false, prefer4DayWeekends: false, preferSequentialOff: false, sequentialOffWeight: 1, threeDayWeekendWeight: 2, fourDayWeekendWeight: 3 },
      };
    },
  };
});
// The approval's decision is the engine's; here a test hands it the writes it wants to see read back.
vi.mock("@/lib/request-approval-outcome", async (importOriginal) => {
  const real = await importOriginal<typeof import("../request-approval-outcome")>();
  return { ...real, decideApproval: (...a: unknown[]) => (hoisted.decide ? hoisted.decide(...a) : (real.decideApproval as (...x: unknown[]) => unknown)(...a)) };
});

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const STAFF = Array.from({ length: 50 }, (_, i) => `sx${String(i + 1).padStart(2, "0")}`);
const DAYS = Array.from({ length: 365 }, (_, i) => new Date(Date.UTC(2027, 0, 1 + i)).toISOString().slice(0, 10));
const count = async (sql: string, p: unknown[] = []) => Number((await q(sql, p)).rows[0].n);

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  return runInScheduleId(SID, fn);
}
/** A library call as a route makes it: inside the schedule and its write gate. */
async function inGate<T>(fn: () => Promise<T>): Promise<T> {
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => inSchedule(fn));
}
async function put(route: "paste" | "roster-paste", body: unknown): Promise<Response> {
  const mod = route === "paste" ? await import("@/app/api/assignments/paste/route") : await import("@/app/api/assignments/roster-paste/route");
  return inSchedule(() => mod.PUT(new Request(`http://x/yosched/api/assignments/${route}`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }) as never));
}
const lockedNeighbor = (staffId: string, date: string) =>
  q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "isLocked", "updatedAt") VALUES ('nb', $1, $2, 'e', 'manual', true, now())`, [staffId, date]);
const neighborRow = async () => (await q(`SELECT "shiftTypeId", "isLocked", source FROM public.assignments WHERE id = 'nb'`)).rows;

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
  hoisted.decide = null;
  await q(`DELETE FROM public.schedule_requests`);
  await q(`DELETE FROM public.assignments`);
});

describe("card #1037: roster paste has a cell cap and reads a box", () => {
  // 200 dates × 10 staff added = 2000 involved cells, the cap.
  const groups = (perDate: number, extraOnLast = 0) => DAYS.slice(0, 200).map((date, i) => ({
    date, addStaffIds: STAFF.slice(0, perDate + (i === 199 ? extraOnLast : 0)), removeStaffIds: [] as string[],
  }));

  it("2000 involved cells apply; a locked cell inside the box (a pasted person, an unpasted date) skips no group", async () => {
    // A locked cell for a pasted person on a date where they are not pasted, inside the box (sx11 is pasted on
    // DAYS[100] only; the box spans DAYS[0..199]).
    await lockedNeighbor(STAFF[10], DAYS[50]);
    const g = groups(10);
    g[100] = { ...g[100], addStaffIds: [...g[100].addStaffIds.slice(0, 9), STAFF[10]] };
    const res = await put("roster-paste", { shiftTypeId: "d", groups: g });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.skippedGroups).toEqual([]);
    expect(body.applied).toHaveLength(2000);
    expect(await count(`SELECT count(*) n FROM public.assignments WHERE "shiftTypeId" = 'd'`)).toBe(2000);
    expect(await neighborRow()).toEqual([{ shiftTypeId: "e", isLocked: true, source: "manual" }]);
  }, 120_000);

  it("2001 involved cells (adds + removes) answer 413 and write nothing", async () => {
    const res = await put("roster-paste", { shiftTypeId: "d", groups: groups(10, 1) });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "Too many cells (max 2000)" });
    expect(await count(`SELECT count(*) n FROM public.assignments`)).toBe(0);
    // Removes count too: 1999 adds + 2 removes.
    const mixed = groups(10);
    mixed[0] = { ...mixed[0], addStaffIds: STAFF.slice(0, 9), removeStaffIds: STAFF.slice(20, 22) };
    mixed[1] = { ...mixed[1], addStaffIds: STAFF.slice(0, 10) };
    const res2 = await put("roster-paste", { shiftTypeId: "d", groups: mixed });
    expect(res2.status).toBe(413);
  }, 120_000);

  it("the cap counts distinct ids per date (a repeated id in one group is one cell)", async () => {
    const g = groups(10);
    g[0] = { ...g[0], addStaffIds: [...g[0].addStaffIds, STAFF[0]] };
    const res = await put("roster-paste", { shiftTypeId: "d", groups: g });
    expect(res.status).toBe(200);
  }, 120_000);
});

describe("card #1037: paste reads a box", () => {
  it("2000 cells apply; a locked neighbor inside the box is untouched and not counted as skipped", async () => {
    await lockedNeighbor(STAFF[3], DAYS[150]);
    // 40 staff × 50 dates spread over the year, never DAYS[150].
    const dates = Array.from({ length: 50 }, (_, i) => DAYS[i * 7]);
    expect(dates).not.toContain(DAYS[150]);
    const cells = STAFF.slice(0, 40).flatMap((s) => dates.map((date) => ({ staffId: s, date, shiftTypeId: "d" })));
    expect(cells).toHaveLength(2000);
    const res = await put("paste", { cells });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.skippedLocked).toBe(0);
    expect(body.applied).toHaveLength(2000);
    expect(await neighborRow()).toEqual([{ shiftTypeId: "e", isLocked: true, source: "manual" }]);
  }, 120_000);

  it("a locked pasted cell is still skipped (exact keys keep the lock check)", async () => {
    await lockedNeighbor(STAFF[3], DAYS[7]);
    const res = await put("paste", { cells: [{ staffId: STAFF[3], date: DAYS[0], shiftTypeId: "d" }, { staffId: STAFF[3], date: DAYS[7], shiftTypeId: "d" }, { staffId: STAFF[3], date: DAYS[14], shiftTypeId: "d" }] });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.skippedLocked).toBe(1);
    expect(await neighborRow()).toEqual([{ shiftTypeId: "e", isLocked: true, source: "manual" }]);
  }, 60_000);
});

describe("card #1037: an approval's ripple reads", () => {
  it("Undo of an approval whose stored ripple is 50 people × a full year runs its compare-and-set read", async () => {
    // The approval placed D on every cell; the grid no longer holds it (empty), so the compare-and-set refuses and the
    // plain release runs. On main the read itself failed (P2029, 36,500 parameters).
    await q(`INSERT INTO public.schedule_requests (id, "staffId", "startDate", "endDate", kind, status, "approvalRipple", "updatedAt")
             SELECT 'r1', $1, $2, $2, 'REQUEST_SHIFT', 'approved',
               (SELECT jsonb_agg(jsonb_build_object('staffId', s, 'date', d, 'before', NULL, 'after', jsonb_build_object('shiftTypeId', 'd', 'source', 'auto')))
                FROM unnest($3::text[]) s, unnest($4::text[]) d), now()`, [STAFF[0], DAYS[0], STAFF, DAYS]);
    const stored = (await q(`SELECT "approvalRipple" r FROM public.schedule_requests WHERE id = 'r1'`)).rows[0].r;
    const { parseRipple } = await import("../request-approval-outcome");
    const ripple = parseRipple(stored);
    expect(ripple).toHaveLength(18_250);
    const { unapproveUnderLocks } = await import("../request-unapprove");
    let released = 0;
    const r = await inGate(() => unapproveUnderLocks({
      requestId: "r1", staffId: STAFF[0], coveredDates: [DAYS[0]], ripple, storedRipple: stored, userId: "u1",
      release: async () => { released++; },
      setStatus: (tx) => tx.scheduleRequest.update({ where: { id: "r1" }, data: { status: "pending", approvalRipple: undefined } }),
    }));
    expect(released).toBe(1);
    expect(r.ripple).toMatchObject({ restored: false });
    expect(r.ripple!.reason).toMatch(/was changed after the approval/);
  }, 120_000);

  it("Undo: a cell inside the box but outside the ripple does not count as changed", async () => {
    // The ripple: two cells far apart, both deleted by the approval (after = null) and still empty. A cell between them
    // (inside the box) holds a shift: it is not the approval's, so the compare-and-set passes.
    const ripple = [
      { staffId: STAFF[0], date: DAYS[0], before: { shiftTypeId: "e", source: "manual", autoMonth: null }, after: null },
      { staffId: STAFF[1], date: DAYS[364], before: { shiftTypeId: "e", source: "manual", autoMonth: null }, after: null },
    ];
    await q(`INSERT INTO public.schedule_requests (id, "staffId", "startDate", "endDate", kind, status, "approvalRipple", "updatedAt")
             VALUES ('r1', $1, $2, $2, 'REQUEST_SHIFT', 'approved', $3::jsonb, now())`, [STAFF[0], DAYS[0], JSON.stringify(ripple)]);
    await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "updatedAt") VALUES ('in-box', $1, $2, 'd', 'manual', now()), ('in-box2', $3, $4, 'd', 'manual', now())`,
      [STAFF[0], DAYS[100], STAFF[1], DAYS[0]]);
    const stored = (await q(`SELECT "approvalRipple" r FROM public.schedule_requests WHERE id = 'r1'`)).rows[0].r;
    const { unapproveUnderLocks } = await import("../request-unapprove");
    const r = await inGate(() => unapproveUnderLocks({
      requestId: "r1", staffId: STAFF[0], coveredDates: [DAYS[0]], ripple, storedRipple: stored, userId: "u1",
      release: async () => {},
      setStatus: (tx) => tx.scheduleRequest.update({ where: { id: "r1" }, data: { status: "pending" } }),
    }));
    // Not refused for a changed cell (whatever the verifier then says about the minimal fixture input).
    expect(r.ripple!.reason ?? "").not.toMatch(/was changed after the approval/);
  }, 120_000);

  it("approval: the before-image of a sparse ripple holds exactly its cells, with each one's before", async () => {
    // Writes on two far-apart days for two people; cells between them, and the other person's other day, are inside
    // the box and outside the writes.
    await q(`INSERT INTO public.assignments (id, "staffId", date, "shiftTypeId", source, "autoMonth", "updatedAt") VALUES
      ('w2', $1, $2, 'e', 'auto', '2027-12', now()),
      ('n1', $3, $4, 'e', 'manual', NULL, now()),
      ('n2', $1, $5, 'e', 'manual', NULL, now())`, [STAFF[1], DAYS[364], STAFF[0], DAYS[100], DAYS[0]]);
    hoisted.decide = () => ({ ok: true, warnings: [], ring: 0, writes: [
      { staffId: STAFF[0], date: DAYS[0], shiftTypeId: "d", source: "request" },
      { staffId: STAFF[1], date: DAYS[364], shiftTypeId: null, source: "auto" },
    ] });
    const { resolveApproval } = await import("../request-approval-resolve");
    let seen: unknown = null;
    const r = await inGate(() => resolveApproval(
      { id: "r1", staffId: STAFF[0], kind: "REQUEST_SHIFT", shiftTypeIds: ["d"], leaveShiftTypeId: null, startDate: DAYS[0], endDate: DAYS[0], strength: "hard", offStrategyOrder: [] },
      "d", "u1", async (_tx, _o, ripple) => { seen = ripple; return null; },
    ));
    expect(r.outcome.ok).toBe(true);
    expect(seen).toEqual([
      { staffId: STAFF[0], date: DAYS[0], before: null, after: { shiftTypeId: "d", source: "request" } },
      { staffId: STAFF[1], date: DAYS[364], before: { shiftTypeId: "e", source: "auto", autoMonth: "2027-12" }, after: null },
    ]);
    expect((await q(`SELECT id, "shiftTypeId" FROM public.assignments WHERE id IN ('n1', 'n2', 'w2') ORDER BY id`)).rows).toEqual([
      { id: "n1", shiftTypeId: "e" }, { id: "n2", shiftTypeId: "e" },
    ]);
  }, 120_000);
});

describe("card #1037: no read in these files builds one OR branch per cell", () => {
  it.each([
    "src/app/api/assignments/paste/route.ts",
    "src/app/api/assignments/roster-paste/route.ts",
    "src/lib/request-approval-resolve.ts",
    "src/lib/request-unapprove.ts",
  ])("%s", (file) => {
    const src = readFileSync(join(process.cwd(), file), "utf8");
    expect(src).not.toMatch(/OR:\s*\w+\.map\(/);
    expect(src).toMatch(/keyBox\(/);
    expect(src).toMatch(/onlyKeys\(/);
  });
});
