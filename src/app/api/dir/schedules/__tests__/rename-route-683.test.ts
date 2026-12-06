import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #683: PATCH /api/dir/schedules (rename a schedule) and PATCH /api/dir/companies (rename a
// company). Who may, what is checked before the work, and how each refusal maps to a status.

const st = vi.hoisted(() => ({
  session: { error: null as null | Response, actor: { loginId: "l1", sv: 1, ep: "E" } } as Record<string, unknown>,
  opts: [] as unknown[],
  renamed: [] as unknown[],
  fail: null as null | Error,
  manage: [] as [string, string][],
  canManage: true,
}));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async (o: unknown) => { st.opts.push(o); return st.session; } }));
vi.mock("@/lib/write-gate", () => ({ dirRoute: (h: unknown) => h }));
vi.mock("@/lib/directory/company-admin", async (orig) => {
  const real = await orig<typeof import("@/lib/directory/company-admin")>();
  return {
    NotCompanyAdminError: real.NotCompanyAdminError,
    CompanyInputError: real.CompanyInputError,
    CompanySlugTakenError: real.CompanySlugTakenError,
    checkCompanyInput: real.checkCompanyInput,
    createCompany: async () => { throw new Error("not here"); },
    canManageCompany: async (l: string, c: string) => { st.manage.push([l, c]); return st.canManage; },
  };
});
vi.mock("@/lib/directory/client", () => ({
  dirPrisma: () => ({
    schedule: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === "s1" ? { companyId: "co1" } : null) },
  }),
}));
vi.mock("@/lib/directory/provision", () => {
  class SlugTakenError extends Error {}
  return { SlugTakenError, provisionSchedule: async () => { throw new Error("not here"); } };
});
vi.mock("@/lib/directory/rename", () => {
  class ScheduleNotReadyError extends Error {}
  return {
    ScheduleNotReadyError,
    renameSchedule: async (actor: unknown, o: { name: string; slug: string }) => { if (st.fail) throw st.fail; st.renamed.push(["schedule", actor, o]); return { name: o.name, slug: o.slug }; },
    renameCompany: async (actor: unknown, o: { name: string; slug: string }) => { if (st.fail) throw st.fail; st.renamed.push(["company", actor, o]); return { name: o.name, slug: o.slug }; },
  };
});

import { PATCH as SCHEDULE } from "../route";
import { PATCH as COMPANY } from "../../companies/route";
import { SlugTakenError } from "@/lib/directory/provision";
import { ScheduleNotReadyError } from "@/lib/directory/rename";
import { CompanyInputError, CompanySlugTakenError, NotCompanyAdminError } from "@/lib/directory/company-admin";
const patch = (h: (r: Request) => Promise<Response>, b: unknown) => h(new Request("http://x/api/dir/x", { method: "PATCH", body: JSON.stringify(b) }));
const actor = { loginId: "l1", sv: 1, ep: "E" };

beforeEach(() => {
  st.session = { error: null, actor };
  st.opts = []; st.renamed = []; st.fail = null; st.manage = []; st.canManage = true;
});

describe("card #683: PATCH /api/dir/schedules (rename a schedule)", () => {
  it("signed out: the session's answer; another company's administrator: 403, nothing renamed", async () => {
    st.session = { error: new Response("no", { status: 401 }) };
    expect((await patch(SCHEDULE, { scheduleId: "s1", name: "B", slug: "b" })).status).toBe(401);
    st.session = { error: null, actor };
    st.canManage = false;
    expect((await patch(SCHEDULE, { scheduleId: "s1", name: "B", slug: "b" })).status).toBe(403);
    expect(st.manage).toEqual([["l1", "co1"]]);
    expect(st.renamed).toEqual([]);
  });
  it("renames with the checked name and address", async () => {
    const res = await patch(SCHEDULE, { scheduleId: "s1", name: "  Night shift  ", slug: "Night" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "Night shift", slug: "night" });
    expect(st.renamed).toEqual([["schedule", actor, { scheduleId: "s1", name: "Night shift", slug: "night" }]]);
  });
  it("refuses an unknown schedule, a reserved or malformed address, a blank name: 400", async () => {
    for (const b of [{ scheduleId: "zz", name: "B", slug: "b" }, { name: "B", slug: "b" }, { scheduleId: "s1", name: "B", slug: "api" }, { scheduleId: "s1", name: "B", slug: "-b" }, { scheduleId: "s1", name: " ", slug: "b" }]) {
      expect((await patch(SCHEDULE, b)).status).toBe(400);
    }
    expect(st.renamed).toEqual([]);
  });
  it("maps each refusal from the rename", async () => {
    for (const [err, code] of [[new SlugTakenError(), 409], [new ScheduleNotReadyError(), 409], [new NotCompanyAdminError(), 403], [new CompanyInputError("Choose a schedule."), 400]] as const) {
      st.fail = err;
      expect((await patch(SCHEDULE, { scheduleId: "s1", name: "B", slug: "b" })).status).toBe(code);
    }
  });
});

describe("card #683: PATCH /api/dir/companies (rename a company)", () => {
  it("server administrators only", async () => {
    st.session = { error: new Response("no", { status: 403 }) };
    expect((await patch(COMPANY, { companyId: "co1", name: "B", slug: "b" })).status).toBe(403);
    expect(st.opts).toEqual([{ serverAdmin: true }]);
    expect(st.renamed).toEqual([]);
  });
  it("renames with the checked name and address", async () => {
    const res = await patch(COMPANY, { companyId: "co1", name: " Acme West ", slug: "Acme-West" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ name: "Acme West", slug: "acme-west" });
    expect(st.renamed).toEqual([["company", actor, { companyId: "co1", name: "Acme West", slug: "acme-west" }]]);
  });
  it("refuses a missing company, a reserved or malformed address, a blank name: 400", async () => {
    for (const b of [{ name: "B", slug: "b" }, { companyId: "co1", name: "B", slug: "api" }, { companyId: "co1", name: "B", slug: "-b" }, { companyId: "co1", name: "", slug: "b" }]) {
      expect((await patch(COMPANY, b)).status).toBe(400);
    }
    expect(st.renamed).toEqual([]);
  });
  it("a taken or retired address is a 409; an unknown company a 400", async () => {
    st.fail = new CompanySlugTakenError();
    expect((await patch(COMPANY, { companyId: "co1", name: "B", slug: "b" })).status).toBe(409);
    st.fail = new CompanyInputError("Choose a company.");
    expect((await patch(COMPANY, { companyId: "co1", name: "B", slug: "b" })).status).toBe(400);
  });
});

describe("card #683: the manage page offers both renames", () => {
  it("a company rename for server administrators and a schedule rename per schedule, both PATCH, with the forwarding note", async () => {
    const { readFileSync } = await import("node:fs");
    // Card #719: the renames moved to the company's page and the schedule's page.
    const company = readFileSync("src/app/admin/[company]/company-view.tsx", "utf8");
    const schedule = readFileSync("src/app/admin/[company]/[schedule]/schedule-view.tsx", "utf8");
    const req = readFileSync("src/app/admin/use-dir-request.ts", "utf8");
    expect(company).toMatch(/\{isServerAdmin && <Button onClick=\{\(\) => toggle\("rename-company"\)\} data-rename-company-open>/);
    expect(company).toMatch(/\{isServerAdmin && open === "rename-company"/);
    expect(company).toMatch(/req\.post\("\/api\/dir\/companies", \{ companyId: company\.id, name: [^}]*slug: [^}]*\}, false, "PATCH"\)/); // card #733: then to the new address
    expect(schedule).toMatch(/req\.post\("\/api\/dir\/schedules", \{ scheduleId: s\.id, name: [^}]*slug: [^}]*\}, false, "PATCH"\)/); // card #733: then to the new address
    expect(req).toContain("{ method, headers");
    expect(company + schedule).toMatch(/Old links and bookmarks keep working[\s\S]*Old links and bookmarks keep working/);
  });
});
