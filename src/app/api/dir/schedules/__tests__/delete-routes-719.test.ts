import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #719 slice 2a: DELETE /api/dir/schedules, DELETE /api/dir/companies, POST …/schedules/restore and
// POST …/companies/restore. Who may ask (the work rechecks under its locks), and how each refusal maps
// to a status and the plain sentence the page shows.

const st = vi.hoisted(() => ({
  session: { error: null as null | Response, actor: { loginId: "l1", sv: 1, ep: "E" } } as Record<string, unknown>,
  opts: [] as unknown[],
  calls: [] as unknown[],
  fail: null as null | Error,
}));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async (o: unknown) => { st.opts.push(o); return st.session; } }));
vi.mock("@/lib/write-gate", () => ({ dirRoute: (h: unknown) => h }));
vi.mock("@/lib/directory/delete", async (orig) => {
  const real = await orig<typeof import("@/lib/directory/delete")>();
  const call = (name: string) => async (actor: unknown, o: unknown) => { if (st.fail) throw st.fail; st.calls.push([name, actor, o]); };
  return { ...real, deleteSchedule: call("deleteSchedule"), deleteCompany: call("deleteCompany"), restoreSchedule: call("restoreSchedule"), restoreCompany: call("restoreCompany") };
});

import { DELETE as DELETE_SCHEDULE } from "../route";
import { DELETE as DELETE_COMPANY } from "../../companies/route";
import { POST as RESTORE_SCHEDULE } from "../restore/route";
import { POST as RESTORE_COMPANY } from "../../companies/restore/route";
import { DeleteError, CONFIRM_SCHEDULE, FIRST_SCHEDULE_UNDELETABLE, COMPANY_CHANGED, RESTORE_COMPANY_FIRST } from "@/lib/directory/delete";
import { ScheduleDeletedError, CompanyDeletedError } from "@/lib/directory/deleted-errors";
import { NotCompanyAdminError } from "@/lib/directory/company-admin";
import { NotServerAdminError, SessionEndedError } from "@/lib/directory/dir-write";
import { ServerAdminGuardError } from "@/lib/directory/logins";

const send = (h: (r: Request) => Promise<Response>, method: string, b: unknown) => h(new Request("http://x/api/dir/x", { method, body: JSON.stringify(b) }));
const actor = { loginId: "l1", sv: 1, ep: "E" };

beforeEach(() => {
  st.session = { error: null, actor };
  st.opts = []; st.calls = []; st.fail = null;
});

describe("card #719: DELETE /api/dir/schedules", () => {
  it("signed out: the session's answer; a missing schedule: 400; nothing deleted", async () => {
    st.session = { error: new Response("no", { status: 401 }) };
    expect((await send(DELETE_SCHEDULE, "DELETE", { scheduleId: "s1", confirmName: "A" })).status).toBe(401);
    st.session = { error: null, actor };
    expect((await send(DELETE_SCHEDULE, "DELETE", { confirmName: "A" })).status).toBe(400);
    expect(st.calls).toEqual([]);
  });
  it("any signed-in login may ask (the work checks the company authority): 200 { ok: true }", async () => {
    const res = await send(DELETE_SCHEDULE, "DELETE", { scheduleId: "s1", confirmName: "Alpha" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(st.opts).toEqual([undefined]);
    expect(st.calls).toEqual([["deleteSchedule", actor, { scheduleId: "s1", confirmName: "Alpha" }]]);
  });
  it("maps each refusal", async () => {
    const cases: [Error, number, string | null][] = [
      [new DeleteError(CONFIRM_SCHEDULE, 400), 400, CONFIRM_SCHEDULE],
      [new DeleteError(FIRST_SCHEDULE_UNDELETABLE, 409), 409, FIRST_SCHEDULE_UNDELETABLE],
      [new ScheduleDeletedError(), 410, "This schedule was deleted."],
      [new NotCompanyAdminError(), 403, null],
      [new SessionEndedError(), 401, null],
      [new ServerAdminGuardError(), 409, null],
    ];
    for (const [e, status, msg] of cases) {
      st.fail = e;
      const res = await send(DELETE_SCHEDULE, "DELETE", { scheduleId: "s1", confirmName: "Alpha" });
      expect(res.status, e.name).toBe(status);
      expect((await res.json()).error).toBe(msg ?? e.message);
    }
    st.fail = new Error("boom");
    await expect(send(DELETE_SCHEDULE, "DELETE", { scheduleId: "s1", confirmName: "Alpha" })).rejects.toThrow("boom");
  });
});

describe("card #719: DELETE /api/dir/companies", () => {
  it("server administrators only (the session check); 200; the refusals", async () => {
    const res = await send(DELETE_COMPANY, "DELETE", { companyId: "c1", confirmName: "North" });
    expect(res.status).toBe(200);
    expect(st.opts).toEqual([{ serverAdmin: true }]);
    expect(st.calls).toEqual([["deleteCompany", actor, { companyId: "c1", confirmName: "North" }]]);
    st.calls = [];
    expect((await send(DELETE_COMPANY, "DELETE", { confirmName: "North" })).status).toBe(400);
    for (const [e, status] of [[new DeleteError(COMPANY_CHANGED, 409), 409], [new CompanyDeletedError(), 410], [new NotServerAdminError(), 403], [new DeleteError("x", 400), 400]] as [Error, number][]) {
      st.fail = e;
      const r = await send(DELETE_COMPANY, "DELETE", { companyId: "c1", confirmName: "North" });
      expect(r.status, e.name).toBe(status);
      expect((await r.json()).error).toBe(e.message);
    }
    expect(st.calls).toEqual([]);
  });
});

describe("card #719: POST restore", () => {
  it("a schedule: server administrators only; 200; 409 while its company is deleted", async () => {
    const res = await send(RESTORE_SCHEDULE, "POST", { scheduleId: "s1" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
    expect(st.opts).toEqual([{ serverAdmin: true }]);
    expect(st.calls).toEqual([["restoreSchedule", actor, { scheduleId: "s1" }]]);
    expect((await send(RESTORE_SCHEDULE, "POST", {})).status).toBe(400);
    st.fail = new DeleteError(RESTORE_COMPANY_FIRST, 409);
    const r = await send(RESTORE_SCHEDULE, "POST", { scheduleId: "s1" });
    expect(r.status).toBe(409);
    expect((await r.json()).error).toBe(RESTORE_COMPANY_FIRST);
  });
  it("a company: server administrators only; 200", async () => {
    st.session = { error: new Response("no", { status: 403 }) };
    expect((await send(RESTORE_COMPANY, "POST", { companyId: "c1" })).status).toBe(403);
    st.session = { error: null, actor };
    const res = await send(RESTORE_COMPANY, "POST", { companyId: "c1" });
    expect(res.status).toBe(200);
    expect(st.opts).toEqual([{ serverAdmin: true }, { serverAdmin: true }]);
    expect(st.calls).toEqual([["restoreCompany", actor, { companyId: "c1" }]]);
  });
});
