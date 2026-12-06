import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #719 slice 2b: POST /api/dir/schedules/erase, POST /api/dir/companies/erase and GET
// /api/dir/erase-preview. Server administrators only (the session check; the work rechecks under its
// locks); each refusal's status and plain sentence; the shapes the page relies on.

const st = vi.hoisted(() => ({
  session: { error: null as null | Response, actor: { loginId: "l1", sv: 1, ep: "E" } } as Record<string, unknown>,
  opts: [] as unknown[],
  calls: [] as unknown[],
  fail: null as null | Error,
  preview: null as unknown,
}));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async (o: unknown) => { st.opts.push(o); return st.session; } }));
vi.mock("@/lib/write-gate", () => ({ dirRoute: (h: unknown) => h }));
vi.mock("@/lib/directory/erase", async (orig) => {
  const real = await orig<typeof import("@/lib/directory/erase")>();
  const call = (name: string) => async (...a: unknown[]) => { if (st.fail) throw st.fail; st.calls.push([name, ...a]); return st.preview; };
  return { ...real, eraseSchedule: call("eraseSchedule"), eraseCompany: call("eraseCompany"), erasePreview: call("erasePreview") };
});

import { POST as ERASE_SCHEDULE } from "../erase/route";
import { POST as ERASE_COMPANY } from "../../companies/erase/route";
import { GET as PREVIEW } from "../../erase-preview/route";
import {
  EraseError, CONFIRM_ERASE_SCHEDULE, CONFIRM_ERASE_COMPANY, FIRST_SCHEDULE_UNERASABLE, FIRST_COMPANY_UNERASABLE, SCHEDULE_NOT_DELETED_FOR_ERASE,
  ITS_COMPANY_DELETED, UNFINISHED_REBUILD, ERASE_COMPANY_CHANGED, ERASE_BUSY, erasedPartly,
} from "@/lib/directory/erase";
import { ScheduleErasedError, CompanyErasedError, SCHEDULE_ALREADY_ERASED, COMPANY_ALREADY_ERASED } from "@/lib/directory/deleted-errors";
import { NotServerAdminError, SessionEndedError } from "@/lib/directory/dir-write";
import { ServerAdminGuardError } from "@/lib/directory/logins";

const send = (h: (r: Request) => Promise<Response>, b: unknown) => h(new Request("http://x/api/dir/x", { method: "POST", body: JSON.stringify(b) }));
const get = (qs: string) => PREVIEW(new Request(`http://x/api/dir/erase-preview${qs}`));
const actor = { loginId: "l1", sv: 1, ep: "E" };

beforeEach(() => {
  st.session = { error: null, actor };
  st.opts = []; st.calls = []; st.fail = null; st.preview = undefined;
});

describe("card #719 2b: POST /api/dir/schedules/erase", () => {
  it("server administrators only; signed out answers the session's status; no id 400; 200 { ok: true }", async () => {
    st.session = { error: new Response("no", { status: 401 }) };
    expect((await send(ERASE_SCHEDULE, { scheduleId: "s1", confirmName: "A" })).status).toBe(401);
    st.session = { error: new Response("no", { status: 403 }) };
    expect((await send(ERASE_SCHEDULE, { scheduleId: "s1", confirmName: "A" })).status).toBe(403);
    st.session = { error: null, actor };
    expect((await send(ERASE_SCHEDULE, { confirmName: "A" })).status).toBe(400);
    expect(st.calls).toEqual([]);
    const res = await send(ERASE_SCHEDULE, { scheduleId: "s1", confirmName: "Alpha" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(st.opts.every((o) => (o as { serverAdmin?: boolean }).serverAdmin === true)).toBe(true);
    expect(st.calls).toEqual([["eraseSchedule", actor, { scheduleId: "s1", confirmName: "Alpha" }]]);
  });
  it("maps each refusal to its status and sentence", async () => {
    const cases: [Error, number][] = [
      [new EraseError(CONFIRM_ERASE_SCHEDULE, 400), 400],
      [new EraseError(SCHEDULE_NOT_DELETED_FOR_ERASE, 409), 409],
      [new EraseError(ITS_COMPANY_DELETED, 409), 409],
      [new EraseError(FIRST_SCHEDULE_UNERASABLE, 409), 409],
      [new EraseError(UNFINISHED_REBUILD, 409), 409],
      [new ScheduleErasedError(SCHEDULE_ALREADY_ERASED), 410],
      [new EraseError(ERASE_BUSY, 503), 503],
      [new NotServerAdminError(), 403],
      [new SessionEndedError(), 401],
      [new ServerAdminGuardError(), 409],
    ];
    for (const [e, status] of cases) {
      st.fail = e;
      const res = await send(ERASE_SCHEDULE, { scheduleId: "s1", confirmName: "Alpha" });
      expect(res.status, e.message).toBe(status);
      expect(await res.json()).toEqual({ error: e.message });
    }
    st.fail = new Error("boom");
    await expect(send(ERASE_SCHEDULE, { scheduleId: "s1", confirmName: "Alpha" })).rejects.toThrow("boom");
  });
});

describe("card #719 2b: POST /api/dir/companies/erase", () => {
  it("server administrators only; 200; each refusal, the run that stopped part way included", async () => {
    const res = await send(ERASE_COMPANY, { companyId: "c1", confirmName: "North" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(st.opts).toEqual([{ serverAdmin: true }]);
    expect(st.calls).toEqual([["eraseCompany", actor, { companyId: "c1", confirmName: "North" }]]);
    expect((await send(ERASE_COMPANY, { confirmName: "North" })).status).toBe(400);
    for (const [e, status] of [
      [new EraseError(CONFIRM_ERASE_COMPANY, 400), 400], [new EraseError(FIRST_COMPANY_UNERASABLE, 409), 409],
      [new EraseError(ERASE_COMPANY_CHANGED, 409), 409], [new CompanyErasedError(COMPANY_ALREADY_ERASED), 410],
      [new EraseError(erasedPartly(2, 5), 503), 503], [new NotServerAdminError(), 403],
    ] as [Error, number][]) {
      st.fail = e;
      const r = await send(ERASE_COMPANY, { companyId: "c1", confirmName: "North" });
      expect(r.status, e.message).toBe(status);
      expect((await r.json()).error).toBe(e.message);
    }
    expect(erasedPartly(2, 5)).toBe("Erased 2 of 5 schedules; the others are still deleted. Try again.");
  });
});

describe("card #719 2b: GET /api/dir/erase-preview", () => {
  it("server administrators only; kind and id required; the preview's shape; refusals 404, 409, 410", async () => {
    st.session = { error: new Response("no", { status: 403 }) };
    expect((await get("?kind=schedule&id=s1")).status).toBe(403);
    st.session = { error: null, actor };
    expect((await get("?kind=other&id=s1")).status).toBe(400);
    expect((await get("?kind=schedule")).status).toBe(400);
    st.preview = { kind: "schedule", id: "s1", name: "Alpha", address: "north/alpha", people: [{ name: "P", email: "user-1@example.com" }], schedules: [], companyAdmins: [] };
    const res = await get("?kind=schedule&id=s1");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(st.preview);
    expect(st.calls).toEqual([["erasePreview", "schedule", "s1"]]);
    expect(st.opts.every((o) => (o as { serverAdmin?: boolean }).serverAdmin === true)).toBe(true);
    for (const [e, status] of [[new EraseError("This schedule was not found.", 404), 404], [new EraseError(SCHEDULE_NOT_DELETED_FOR_ERASE, 409), 409],
      [new ScheduleErasedError(SCHEDULE_ALREADY_ERASED), 410], [new SessionEndedError(), 401]] as [Error, number][]) {
      st.fail = e;
      const r = await get("?kind=company&id=c1");
      expect(r.status, e.message).toBe(status);
      expect(await r.json()).toEqual({ error: e.message });
    }
  });
});
