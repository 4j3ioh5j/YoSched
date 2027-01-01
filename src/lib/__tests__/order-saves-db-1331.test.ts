import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from "vitest";
import type { NextRequest } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";
import { inOrder, moved, saveShiftOrder } from "@/app/settings/shift-order";

// Card #1331 on a REAL Postgres (a private embedded server; never the live database). Four saves used the array form of
// $transaction, which the schedule-scoped client refuses, so each answered 500 and stored nothing: the order of the shift
// types, the manual order of the staff columns, the auto-generation priority, and a note on past days. And a save of one
// shift keeps its stored place, whatever place the page still has for it.

vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, session: { user: { id: "u", name: "The owner" } }, userId: "u", permissions: [], staffId: null, loginId: "l1", actor: { loginId: "l1", sv: 0, ep: "e" } }),
}));

let pg: TestPg;
let SID: string;
const q = async (sql: string, p: unknown[] = []) => (await pg.admin.query(sql, p)).rows;
async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { gateFor } = await import("@/lib/write-gate");
  return gateFor(SID).shared(() => runInScheduleId(SID, fn));
}
async function call(mod: unknown, method: "PUT" | "POST", body: unknown) {
  const res = await inSchedule(() => (mod as Record<string, (r: NextRequest) => Promise<Response>>)[method]({ json: async () => body } as unknown as NextRequest));
  return { status: res.status, body: await res.json() };
}
const shiftOrder = async () => (await q(`SELECT id, "sortOrder" FROM public.shift_types ORDER BY "sortOrder", id`)).map((r) => `${r.id}${r.sortOrder}`);

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  SID = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`))[0].id;
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  await q(`DELETE FROM public.shift_types`);
  await q(`INSERT INTO public.shift_types (id, name, code, "defaultHours", "sortOrder", "updatedAt") VALUES ('a', 'Late', 'AAA', 8, 0, now()), ('b', 'Night', 'BBB', 8, 1, now()), ('c', 'Day', 'CCC', 8, 2, now())`);
  await q(`INSERT INTO public.employment_types (id, name, "updatedAt") VALUES ('t1', 'Test type', now())`);
  await q(`INSERT INTO public.staff (id, name, initials, "employmentTypeId", "sortOrder", "updatedAt") VALUES ('s1', 'One', 'P1', 't1', 1, now()), ('s2', 'Two', 'P2', 't1', 2, now())`);
}, 180_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 60_000);
afterEach(() => vi.unstubAllGlobals());

describe("saves of an order, and of notes on past days (card #1331)", () => {
  it("a dragged shift order is stored, and a later save of a shift keeps it", async () => {
    expect(await call(await import("@/app/api/settings/shift-types/reorder/route"), "POST", { ids: ["c", "a", "b"] })).toEqual({ status: 200, body: { ok: true } });
    expect(await shiftOrder()).toEqual(["c0", "a1", "b2"]);

    // The page still has the place it loaded the shift with.
    expect((await call(await import("@/app/api/settings/shift-types/route"), "PUT", { id: "c", name: "Day 2", sortOrder: 2 })).body).toMatchObject({ name: "Day 2", sortOrder: 0 });
    const { readActivationState } = await import("@/lib/shift-activation");
    const { prisma } = await import("@/lib/prisma");
    const state = await inSchedule(() => readActivationState(prisma, "c"));
    const on = { id: "c", version: state!.version, autoSchedulable: true, eligibleStaffIds: [], defaultEmploymentTypeIds: [], shift: { name: "Day 3", sortOrder: 2 } };
    expect((await call(await import("@/app/api/settings/shift-types/activation/route"), "POST", on)).status).toBe(200);
    expect(await q(`SELECT name, "autoSchedulable" FROM public.shift_types WHERE id = 'c'`)).toEqual([{ name: "Day 3", autoSchedulable: true }]);
    expect(await shiftOrder()).toEqual(["c0", "a1", "b2"]);
  });

  it("one unknown shift in the list stores nothing", async () => {
    const before = await shiftOrder();
    await expect(call(await import("@/app/api/settings/shift-types/reorder/route"), "POST", { ids: ["b", "gone", "a"] })).rejects.toThrow();
    expect(await shiftOrder()).toEqual(before);
  });

  it("the manual staff order is stored", async () => {
    expect((await call(await import("@/app/api/staff/reorder/route"), "POST", { orderedIds: ["s2", "s1"] })).status).toBe(200);
    expect(await q(`SELECT id, "sortOrder" FROM public.staff ORDER BY "sortOrder"`)).toEqual([{ id: "s2", sortOrder: 1 }, { id: "s1", sortOrder: 2 }]);
  });

  it("the auto-generation priority and the hours policy are stored", async () => {
    const keys = ["overHours", "underHours", "equity"];
    await q(`DELETE FROM public.autogen_factors`);
    for (const [i, k] of keys.entries()) await q(`INSERT INTO public.autogen_factors (id, key, label, "sortOrder") VALUES ($1, $1, $1, $2)`, [k, i]);
    const order = [...keys].reverse();
    const res = await call(await import("@/app/api/settings/autogen-factors/route"), "PUT", { order, policies: { overHours: "prohibited" } });
    expect(res.status).toBe(200);
    expect(res.body.map((f: { key: string }) => f.key)).toEqual(order);
    expect(await q(`SELECT "hoursPolicy" FROM public.autogen_factors WHERE key = 'overHours'`)).toEqual([{ hoursPolicy: "prohibited" }]);
  });

  it("a note on past days is stored on each day", async () => {
    const put = async (note: string) => call(await import("@/app/api/request-day-notes/route"), "PUT", { staffId: "s1", dates: ["2020-01-01", "2020-01-02"], note });
    expect((await put("short staffed")).status).toBe(200);
    expect((await put("changed")).status).toBe(200);
    expect(await q(`SELECT note FROM public.request_day_notes WHERE "staffId" = 's1'`)).toEqual([{ note: "changed" }, { note: "changed" }]);
  });

  it("the page moves a row, and says when its order was not stored", async () => {
    expect(moved(["a", "b", "c", "d"], 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(moved(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(inOrder([{ id: "new" }, { id: "a" }, { id: "b" }], ["b", "a"]).map((s) => s.id)).toEqual(["b", "a", "new"]);
    vi.stubGlobal("fetch", async () => new Response("{}", { status: 200 }));
    expect(await saveShiftOrder(["a"])).toBeNull();
    vi.stubGlobal("fetch", async () => new Response("", { status: 500 }));
    expect(await saveShiftOrder(["a"])).toBe("The new order was not saved: Save failed (500)");
    vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
    expect(await saveShiftOrder(["a"])).toMatch(/could not be reached/);
  });
});
