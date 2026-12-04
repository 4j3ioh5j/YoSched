import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #612 S3b/S4: the New schedule and Copy schedule routes. A server administrator or (S4) an
// administrator of the company (canManageCompany); the name and
// address are checked; each refusal from the work below maps to its own status.

const st = vi.hoisted(() => ({
  session: { error: null as null | Response, actor: { loginId: "l1", sv: 1, ep: "E" } } as Record<string, unknown>,
  opts: [] as unknown[],
  made: [] as unknown[],
  fail: null as null | Error,
  manage: [] as [string, string][],
  canManage: true,
}));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async (o: unknown) => { st.opts.push(o); return st.session; } }));
vi.mock("@/lib/write-gate", () => ({ dirRoute: (h: unknown) => h }));
vi.mock("@/lib/directory/company-admin", () => {
  class NotCompanyAdminError extends Error {}
  return { NotCompanyAdminError, canManageCompany: async (l: string, c: string) => { st.manage.push([l, c]); return st.canManage; } };
});
vi.mock("@/lib/directory/client", () => ({
  dirPrisma: () => ({
    company: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === "co1" ? { id: "co1", slug: "acme" } : null) },
    schedule: { findUnique: async ({ where }: { where: { id: string } }) => (where.id === "s1" ? { id: "s1", companyId: "co1", status: "ready", company: { slug: "acme" } } : null) },
    login: { findUnique: async () => ({ name: "Admin" }) },
  }),
}));
vi.mock("@/lib/directory/provision", () => {
  class SlugTakenError extends Error {}
  return { SlugTakenError, provisionSchedule: async (o: unknown) => { if (st.fail) throw st.fail; st.made.push(o); return { id: "cnew", schemaName: "s_cnew" }; } };
});
vi.mock("@/lib/directory/copy-schedule", () => {
  class CopyNotAllowedError extends Error {}
  class CopySourceVersionError extends Error {}
  return { CopyNotAllowedError, CopySourceVersionError, copySchedule: async (o: unknown) => { if (st.fail) throw st.fail; st.made.push(o); return { id: "ccopy", schemaName: "s_ccopy" }; } };
});

import { POST as NEW } from "../route";
import { POST as COPY } from "../copy/route";
import { SlugTakenError } from "@/lib/directory/provision";
import { CopyNotAllowedError, CopySourceVersionError } from "@/lib/directory/copy-schedule";
const post = (h: (r: Request) => Promise<Response>, b: unknown) => h(new Request("http://x/api/dir/schedules", { method: "POST", body: JSON.stringify(b) }));

beforeEach(() => {
  st.session = { error: null, actor: { loginId: "l1", sv: 1, ep: "E" } };
  st.opts = []; st.made = []; st.fail = null; st.manage = []; st.canManage = true;
});

describe("card #612 S3b: POST /api/dir/schedules", () => {
  it("a server administrator or an administrator of the company (S4); anyone else 403", async () => {
    st.session = { error: new Response("no", { status: 401 }) };
    expect((await post(NEW, { companyId: "co1", name: "B", slug: "b" })).status).toBe(401);
    st.session = { error: null, actor: { loginId: "l1", sv: 1, ep: "E" } };
    st.canManage = false;
    expect((await post(NEW, { companyId: "co1", name: "B", slug: "b" })).status).toBe(403);
    expect(st.manage).toEqual([["l1", "co1"]]);
    expect(st.made).toEqual([]);
  });
  it("makes the schedule with the creator, and answers its address", async () => {
    const res = await post(NEW, { companyId: "co1", name: "  Second  ", slug: "Second" });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual({ id: "cnew", address: "acme/second" });
    expect(st.made).toEqual([{ companyId: "co1", name: "Second", slug: "second", creator: { loginId: "l1", name: "Admin" } }]);
  });
  it("refuses a reserved or malformed address, a missing name, an unknown company", async () => {
    for (const b of [{ companyId: "co1", name: "B", slug: "api" }, { companyId: "co1", name: "B", slug: "-b" }, { companyId: "co1", name: " ", slug: "b" }, { companyId: "nope", name: "B", slug: "b" }]) {
      expect((await post(NEW, b)).status).toBe(400);
    }
    expect(st.made).toEqual([]);
  });
  it("an address the company already uses is a 409", async () => {
    st.fail = new SlugTakenError();
    expect((await post(NEW, { companyId: "co1", name: "B", slug: "b" })).status).toBe(409);
  });
});

describe("card #612 S3b: POST /api/dir/schedules/copy", () => {
  it("copies into the source's company; without access unless asked", async () => {
    const res = await post(COPY, { sourceScheduleId: "s1", name: "Copy", slug: "copy" });
    expect(res.status).toBe(201);
    expect(st.made).toEqual([{ sourceScheduleId: "s1", companyId: "co1", name: "Copy", slug: "copy", withAccess: false, creator: { loginId: "l1", name: "Admin" } }]);
  });
  it("maps each refusal", async () => {
    for (const [err, code] of [[new CopyNotAllowedError(), 403], [new CopySourceVersionError(), 503], [new SlugTakenError(), 409]] as const) {
      st.fail = err;
      expect((await post(COPY, { sourceScheduleId: "s1", name: "C", slug: "c" })).status).toBe(code);
    }
  });
  it("an administrator of another company: 403, nothing copied (S4)", async () => {
    st.canManage = false;
    expect((await post(COPY, { sourceScheduleId: "s1", name: "C", slug: "c" })).status).toBe(403);
    expect(st.manage).toEqual([["l1", "co1"]]);
    expect(st.made).toEqual([]);
  });
  it("an unknown source is a 400", async () => {
    expect((await post(COPY, { sourceScheduleId: "zz", name: "C", slug: "c" })).status).toBe(400);
  });
});
