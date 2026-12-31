import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1261 on a REAL Postgres (a private embedded server; never the live database): the settings that share a
// shift out by FTE are saved, read back and handed to the auto-scheduler; "Count together with" is kept by id, so a
// rename keeps it; it can't name the shift itself or a missing one; and a shift named by another can't be deleted.

const auth = vi.hoisted(() => ({ permissions: ["settings:view", "settings:edit"] }));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, session: { user: { id: "u", name: "The owner" } }, userId: "u", permissions: auth.permissions, staffId: null, loginId: "l1", actor: { loginId: "l1", sv: 0, ep: "e" } }),
}));

let pg: TestPg;
let SID: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
async function call(route: "shift-types" | "scheduling-preferences" | "shift-types/activation" | "distribution-rules", method: "PUT" | "POST" | "DELETE", body: unknown) {
  const mod = (route === "shift-types" ? await import("@/app/api/settings/shift-types/route")
    : route === "distribution-rules" ? await import("@/app/api/settings/distribution-rules/route")
    : route === "scheduling-preferences" ? await import("@/app/api/settings/scheduling-preferences/route")
    : await import("@/app/api/settings/shift-types/activation/route")) as unknown as Record<string, (r: NextRequest) => Promise<Response>>;
  const res = await inSchedule(() => mod[method]({ json: async () => body } as unknown as NextRequest));
  return { status: res.status, body: await res.json() };
}
const row = async (id: string) => (await q(`SELECT code, "shareLimit", "distributeBy", "shareWithShiftId", "shareRequestsOver", "pairedWeekendCount", "shareAllDays", "sharePreferredFirst", "shareFewDaysFirst", "shareExtraRequestsTie", "singleForHours", "ownRequestsOverNext" FROM public.shift_types WHERE id = $1`, [id])).rows[0];
const HOW = { shareAllDays: true, sharePreferredFirst: true, shareFewDaysFirst: true, shareExtraRequestsTie: true, singleForHours: true, ownRequestsOverNext: "auto" }; // cards #1266, #1303
const OFF = { shareLimit: false, distributeBy: null, shareWithShiftId: null, shareRequestsOver: true, pairedWeekendCount: 1, shareAllDays: false, sharePreferredFirst: false, shareFewDaysFirst: false, shareExtraRequestsTie: false, singleForHours: false, ownRequestsOverNext: "no" };

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);
beforeEach(async () => {
  await q(`DELETE FROM public.shift_types`);
  await q(`DELETE FROM public.scheduling_preferences`);
  await q(`INSERT INTO public.shift_types (id, name, code, "defaultHours", "updatedAt") VALUES ('a', 'Late', 'AAA', 8, now()), ('b', 'Night', 'BBB', 8, now()), ('c', 'Day', 'CCC', 8, now())`);
});

describe("sharing by FTE: the settings (card #1261)", () => {
  it("start off, are saved, and reach the auto-scheduler's input", async () => {
    expect(await row("a")).toEqual({ code: "AAA", ...OFF });
    const on = { shareLimit: true, distributeBy: "head", shareWithShiftId: "b", shareRequestsOver: false, pairedWeekendCount: 2, ...HOW };
    expect((await call("shift-types", "PUT", { id: "a", ...on })).status).toBe(200);
    expect(await row("a")).toEqual({ code: "AAA", ...on });
    expect((await call("scheduling-preferences", "PUT", { requestsBeatWeekdays: true })).body).toMatchObject({ requestsBeatWeekdays: true });

    const { buildAutoScheduleInput } = await import("@/lib/build-auto-schedule-input");
    const input = await inSchedule(() => buildAutoScheduleInput("2027-03-01", "2027-03-31"));
    expect(input.shiftTypes.find((s) => s.id === "a")).toMatchObject(on);
    expect(input.shiftTypes.find((s) => s.id === "b")).toMatchObject({ ...OFF, distributeBy: "head" }); // one load with a
    expect(input.schedulingPreferences.requestsBeatWeekdays).toBe(true);
  });

  it("requests just before and just after the range come separately, for the day-after setting only (card #1303)", async () => {
    const { buildAutoScheduleInput } = await import("@/lib/build-auto-schedule-input");
    const { prisma } = await import("@/lib/prisma");
    const { dates } = await inSchedule(() => buildAutoScheduleInput("2027-03-01", "2027-03-31"));
    const day = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000);
    const [first, last] = [dates[0], dates[dates.length - 1]];
    const staff = await inSchedule(() => prisma.staff.create({ data: { name: "Test Person", initials: "TP", employmentType: { create: { name: "Test type" } } } }));
    try {
      const asks = [["far", day(first, -2)], ["before", day(first, -1)], ["inside", day(first, 0)], ["after", day(last, 1)], ["later", day(last, 2)]] as const;
      for (const [id, d] of asks) await inSchedule(() => prisma.scheduleRequest.create({ data: { id, staffId: staff.id, kind: "REQUEST_SHIFT", shiftTypeIds: ["a"], startDate: d, endDate: d, status: "pending", source: "manual" } }));
      const input = await inSchedule(() => buildAutoScheduleInput("2027-03-01", "2027-03-31"));
      expect(input.edgeRequests!.map((r) => r.id).sort()).toEqual(["after", "before"]);
      expect(input.scheduleRequests!.map((r) => r.id)).toEqual(["inside"]);
    } finally {
      await inSchedule(() => prisma.staff.delete({ where: { id: staff.id } }));
    }
  });

  it("a rename, and a save that doesn't mention them, keep them", async () => {
    await call("shift-types", "PUT", { id: "a", shareLimit: true, shareWithShiftId: "b" });
    expect((await call("shift-types", "PUT", { id: "b", code: "NEWB" })).status).toBe(200);
    expect((await call("shift-types", "PUT", { id: "a", code: "NEWA" })).status).toBe(200);
    expect(await row("a")).toMatchObject({ code: "NEWA", shareLimit: true, shareWithShiftId: "b" });
  });

  it("refuses a link to the shift itself or to a missing shift, and bad values, and writes nothing", async () => {
    for (const bad of [{ shareWithShiftId: "a" }, { shareWithShiftId: "gone" }, { shareWithShiftId: "" }, { shareWithShiftId: 3 }, { shareLimit: "yes" }, { distributeBy: "fte" }, { distributeBy: "" }, { shareRequestsOver: null }, { pairedWeekendCount: 3 }, ...Object.keys(HOW).map((k) => ({ [k]: 1 }))]) {
      expect((await call("shift-types", "PUT", { id: "a", name: "Changed", ...bad })).status, JSON.stringify(bad)).toBe(400);
    }
    const { readActivationState } = await import("@/lib/shift-activation");
    const { prisma } = await import("@/lib/prisma");
    const state = await inSchedule(() => readActivationState(prisma, "a"));
    const activation = { id: "a", version: state!.version, autoSchedulable: true, eligibleStaffIds: [], defaultEmploymentTypeIds: [] };
    expect((await call("shift-types/activation", "POST", { ...activation, shift: { shareWithShiftId: "gone" } })).status).toBe(400);
    expect((await q(`SELECT name, "autoSchedulable" FROM public.shift_types WHERE id = 'a'`)).rows[0]).toEqual({ name: "Late", autoSchedulable: false });
    expect(await row("a")).toEqual({ code: "AAA", ...OFF });
    expect((await call("scheduling-preferences", "PUT", { requestsBeatWeekdays: "yes" })).status).toBe(400);
  });

  it("a shift another one is counted together with can't be deleted until the link is removed there", async () => {
    await call("shift-types", "PUT", { id: "a", shareWithShiftId: "b" });
    const refused = await call("shift-types", "DELETE", { id: "b" });
    expect(refused).toMatchObject({ status: 409, body: { error: "Cannot delete: AAA is counted together with BBB. Remove it there first.", reason: "share-linked" } });
    expect(await row("b")).toBeDefined();
    await call("shift-types", "PUT", { id: "a", shareWithShiftId: null });
    expect((await call("shift-types", "DELETE", { id: "b" })).status).toBe(200);
    expect(await row("b")).toBeUndefined();
  });

  it("undoing a delete brings the settings back, without a link to a shift that is gone by then", async () => {
    const old = { code: "AAA", name: "Late", shareLimit: true, shareRequestsOver: false, pairedWeekendCount: 2, ...HOW };
    expect((await call("shift-types", "DELETE", { id: "a" })).status).toBe(200);
    const back = await call("shift-types", "POST", { ...old, shareWithShiftId: "b" });
    expect(back.body).toMatchObject({ ...old, shareWithShiftId: "b" });
    await call("shift-types", "DELETE", { id: back.body.id });
    expect((await call("shift-types", "POST", { ...old, shareWithShiftId: "gone" })).body).toMatchObject({ ...old, shareWithShiftId: null });
  });
});

describe("how a load is distributed (card #1327)", () => {
  const by = async () => Object.fromEntries((await q(`SELECT id, "distributeBy" FROM public.shift_types ORDER BY id`)).rows.map((r) => [r.id, r.distributeBy]));
  const set = (id: string, o: { share?: boolean; by?: string | null; with?: string | null }) =>
    q(`UPDATE public.shift_types SET "shareLimit" = $2, "distributeBy" = $3, "shareWithShiftId" = $4 WHERE id = $1`, [id, o.share ?? true, o.by ?? null, o.with ?? null]);
  const allocate = (staffId: string, shiftTypeId: string, percent = 40) => q(`INSERT INTO public.staff_allocations (id, "staffId", "shiftTypeId", percent) VALUES ($1, $2, $3, $4)`, [`${staffId}-${shiftTypeId}`, staffId, shiftTypeId, percent]);
  const put = (id: string, o: Record<string, unknown>) => call("shift-types", "PUT", { id, ...o });
  const activate = async (shift: Record<string, unknown>) => {
    const { readActivationState } = await import("@/lib/shift-activation");
    const { prisma } = await import("@/lib/prisma");
    const state = await inSchedule(() => readActivationState(prisma, "a"));
    return call("shift-types/activation", "POST", { id: "a", version: state!.version, autoSchedulable: true, eligibleStaffIds: ["s1"], defaultEmploymentTypeIds: [], shift });
  };

  beforeEach(async () => {
    auth.permissions = ["settings:view", "settings:edit"];
    await q(`DELETE FROM public.staff`);
    await q(`INSERT INTO public.employment_types (id, name, "updatedAt") VALUES ('et', 'Staff type', now()) ON CONFLICT DO NOTHING`);
    await q(`INSERT INTO public.staff (id, name, initials, "employmentTypeId", "ftePercentage", "updatedAt") VALUES ('s1', 'One', 'S1', 'et', 1, now()), ('s2', 'Two', 'S2', 'et', 0.5, now())`);
  });

  it("a change goes to every shift counted together, also one with no monthly share, and says what the others were", async () => {
    await set("a", { by: "total", with: "b" });
    await set("b", { by: "total", with: "c" });
    await set("c", { share: false });
    const saved = await put("a", { distributeBy: "head", name: "Changed" });
    expect(saved).toMatchObject({ status: 200, body: { id: "a", name: "Changed", distributeBy: "head", followed: [{ id: "b", distributeBy: "head", was: "total" }, { id: "c", distributeBy: "head", was: null }] } });
    expect(await by()).toEqual({ a: "head", b: "head", c: "head" });
    // Saved again as it is, or by an old page that doesn't know the setting: nothing moves.
    expect((await put("b", { shareLimit: true, shareWithShiftId: "c" })).body).toMatchObject({ distributeBy: "head", followed: [] });
    expect(await by()).toEqual({ a: "head", b: "head", c: "head" });
  });

  it("linking two loads keeps the edited shift's way; a shift with no share of its own takes that of the load it joins", async () => {
    await set("a", { by: "total" });
    await set("b", { by: "head" });
    expect((await put("a", { shareWithShiftId: "b" })).body.followed).toEqual([{ id: "b", distributeBy: "total", was: "head" }]);
    await set("a", { share: false, by: "total" });
    await set("b", { by: "head" });
    expect((await put("a", { shareWithShiftId: "b", shareLimit: true })).body).toMatchObject({ distributeBy: "head", followed: [] });
    // Chosen in the same save, also when it was stored already: the load it joins follows.
    await set("a", { share: false, by: "total" });
    await set("b", { by: "head" });
    expect((await put("a", { shareWithShiftId: "b", shareLimit: true, distributeBy: "total" })).body).toMatchObject({ distributeBy: "total", followed: [{ id: "b", distributeBy: "total", was: "head" }] });
  });

  it("the department's own setting is a way too: linked shifts that both follow it go on doing so", async () => {
    await set("a", {});
    await set("b", { by: "head" });
    await put("a", { shareWithShiftId: "b" });
    expect(await by()).toEqual({ a: null, b: null, c: null });
  });

  it("never by unallocated FTE while someone is allocated to a shift of the load, whichever setting would do it", async () => {
    await allocate("s2", "b");
    await allocate("s1", "b");
    const refused = { status: 409, body: { error: "Can't distribute by unallocated FTE: part of someone's FTE is allocated to BBB (S1, S2). Remove that on the Staff page first." } };
    const start = async () => { await set("a", { by: "unallocated" }); await set("b", { by: "total" }); };
    await start();
    expect(await put("b", { distributeBy: "unallocated", name: "Changed" })).toEqual(refused); // chosen
    expect(await put("a", { shareWithShiftId: "b" })).toEqual(refused); // two loads linked
    expect(await activate({ shareWithShiftId: "b" })).toEqual(refused); // the same from the activation panel
    await set("b", { share: false, by: "unallocated" });
    expect(await put("b", { shareLimit: true })).toEqual(refused); // its share turned on over a stored one
    const { rows } = await q(`SELECT id, name, "shareLimit", "shareWithShiftId", "autoSchedulable" FROM public.shift_types WHERE id <> 'c' ORDER BY id`);
    expect(rows).toEqual([{ id: "a", name: "Late", shareLimit: true, shareWithShiftId: null, autoSchedulable: false }, { id: "b", name: "Night", shareLimit: false, shareWithShiftId: null, autoSchedulable: false }]);
    // Free again: allowed. The activation panel passes on what followed.
    await q(`DELETE FROM public.staff_allocations`);
    await start();
    expect(await activate({ shareWithShiftId: "b" })).toMatchObject({ status: 200, body: { shift: { distributeBy: "unallocated" }, followed: [{ id: "b", distributeBy: "unallocated", was: "total" }] } });
  });

  it("a load that is by unallocated FTE already is never refused for an allocation a restore left", async () => {
    await set("a", { by: "unallocated", with: "b" });
    await set("b", { by: "unallocated" });
    await allocate("s1", "b");
    expect((await put("a", { shareWithShiftId: null })).status).toBe(200);
    expect((await put("a", { shareWithShiftId: "b", name: "Again" })).status).toBe(200);
  });

  it("bringing back a deleted shift never changes the shifts it joins", async () => {
    await set("b", { by: "unallocated" });
    await allocate("s1", "b"); // left by a restore
    const back = await call("shift-types", "POST", { code: "AAB", name: "Late", shareLimit: true, distributeBy: "total", shareWithShiftId: "b" });
    expect(back).toMatchObject({ status: 200, body: { distributeBy: "unallocated", shareWithShiftId: "b" } });
    expect((await by()).b).toBe("unallocated");
    expect((await call("shift-types", "POST", { code: "AAC", name: "Late", shareLimit: true, distributeBy: "head" })).body.distributeBy).toBe("head");
  });

  it("a link waits for an allocation that is being saved, then is refused", async () => {
    await set("a", { by: "unallocated" });
    const { prisma } = await import("@/lib/prisma");
    const { lockShiftDistribution } = await import("@/lib/shift-distribution");
    let go = () => {}, locked = () => {};
    const held = new Promise<void>((r) => { go = r; }), isLocked = new Promise<void>((r) => { locked = r; });
    const other = inSchedule(() => prisma.$transaction(async (tx) => {
      await lockShiftDistribution(tx);
      locked();
      await held;
      await tx.staffAllocation.create({ data: { staffId: "s1", shiftTypeId: "b", percent: 40 } });
    }, { timeout: 20_000 }));
    await isLocked;
    const mine = put("a", { shareWithShiftId: "b" });
    try {
      await vi.waitFor(async () => expect((await q(`SELECT count(*)::int n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`)).rows[0].n).toBe(1), { timeout: 4_000 });
    } finally { go(); }
    await other;
    expect((await mine).status).toBe(409);
    expect((await row("a")).shareWithShiftId).toBeNull();
  });

  it("a distribution rule is set for every shift with a monthly share, and a new one takes what they agree on", async () => {
    await set("a", {});
    await set("b", {});
    await q(`UPDATE public.shift_types SET "shareAllDays" = true WHERE id = 'b'`);
    expect(await call("distribution-rules", "PUT", { rule: "shareAllDays", value: true })).toEqual({ status: 200, body: { rule: "shareAllDays", value: true, before: [{ id: "a", was: false }, { id: "b", was: true }] } });
    expect([(await row("a")).shareAllDays, (await row("b")).shareAllDays, (await row("c")).shareAllDays]).toEqual([true, true, false]);
    for (const bad of [{ rule: "shareLimit", value: true }, { rule: "shareAllDays", value: "yes" }, {}]) expect((await call("distribution-rules", "PUT", bad)).status, JSON.stringify(bad)).toBe(400);
    // a and b differ on "few days first": the new shift keeps what it had or sent; on the others it follows them.
    await q(`UPDATE public.shift_types SET "shareFewDaysFirst" = true WHERE id = 'b'`);
    expect((await put("c", { shareLimit: true, shareAllDays: false, shareFewDaysFirst: true })).body).toMatchObject({ shareAllDays: true, shareFewDaysFirst: true, sharePreferredFirst: false });
    expect((await call("shift-types", "POST", { code: "DDD", name: "New", shareLimit: true })).body).toMatchObject({ shareAllDays: true, shareFewDaysFirst: false });
    // Once it has its share, an old page can still set one of its own.
    expect((await put("c", { shareLimit: true, shareAllDays: false })).body.shareAllDays).toBe(false);
  });

  it("each person's part for every way to distribute it needs both permissions", async () => {
    const { GET } = await import("@/app/api/settings/shift-types/shares/route") as unknown as { GET: (r: NextRequest) => Promise<Response> };
    const get = async (id: string) => { const res = await inSchedule(() => GET({ nextUrl: new URL(`http://test.invalid/?id=${id}`) } as unknown as NextRequest)); return { status: res.status, body: await res.json() }; };
    await q(`INSERT INTO public.staff_eligible_shifts (id, "staffId", "shiftTypeId") VALUES ('e1', 's1', 'a'), ('e2', 's2', 'a')`);
    await allocate("s1", "b", 50);
    await allocate("s1", "a", 25); // on the shift itself: counts as on the Staff page
    expect((await get("a")).status).toBe(403);
    auth.permissions = ["settings:view", "staff:view"];
    expect((await get("gone")).status).toBe(404);
    expect((await get("a")).body.people).toEqual([
      { id: "s1", initials: "S1", fte: 1, unallocated: 0.25, share: { unallocated: 0.25 / 0.75, total: 1 / 1.5, head: 0.5 } },
      { id: "s2", initials: "S2", fte: 0.5, unallocated: 0.5, share: { unallocated: 0.5 / 0.75, total: 0.5 / 1.5, head: 0.5 } },
    ]);
  });
});
