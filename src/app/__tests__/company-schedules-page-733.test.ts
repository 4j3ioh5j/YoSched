import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// Card #733 slice 2: the /<company>/schedules page itself: its guards, and the links it shows.

const st = vi.hoisted(() => ({
  header: null as string | null,
  session: {} as Record<string, unknown>,
  managed: [] as { id: string; slug: string; name: string }[],
  open: [] as Record<string, unknown>[],
  moved: {} as Record<string, string>,
}));
class Redirect extends Error { constructor(public to: string) { super(`redirect ${to}`); } }
class NotFound extends Error { constructor() { super("notFound"); } }
vi.mock("next/headers", () => ({ headers: async () => new Headers(st.header ? { "x-yosched-schedule": st.header } : {}) }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Redirect(to); },
  notFound: () => { throw new NotFound(); },
  usePathname: () => "/",
}));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async () => st.session }));
vi.mock("@/lib/directory/company-admin", () => ({ managedCompanies: async () => st.managed }));
vi.mock("@/lib/directory/logins", () => ({ schedulesForLogin: async () => st.open }));
vi.mock("@/lib/directory/admin-link", () => ({ showsAdminLink: async () => st.managed.length > 0 }));
const COMPANIES = [{ id: "c1", slug: "acme", name: "Acme" }, { id: "c2", slug: "other", name: "Other Co" }];
const ROWS = [
  { id: "s1", companyId: "c1", companySlug: "acme", slug: "icu", name: "ICU", schemaName: "s_s1", status: "ready" },
  { id: "s2", companyId: "c1", companySlug: "acme", slug: "er", name: "ER", schemaName: "s_s2", status: "ready" },
  { id: "s4", companyId: "c1", companySlug: "acme", slug: "old", name: "Old", schemaName: "s_s4", status: "ready", deleted: true },
  { id: "s3", companyId: "c2", companySlug: "other", slug: "desk", name: "Desk", schemaName: "s_s3", status: "ready" },
];
vi.mock("@/lib/directory/schedules", () => ({ listSchedules: async () => ROWS }));
vi.mock("@/lib/directory/company-list", async (orig) => ({
  ...(await orig<typeof import("@/lib/directory/company-list")>()),
  activeCompanies: async () => COMPANIES,
}));
vi.mock("@/lib/directory/addresses", () => ({ companyIdByAddress: async (s: string) => st.moved[s] ?? null, scheduleIdByAddress: async () => null }));
vi.mock("@/app/nav-header", () => ({ NavHeader: ({ admin }: { admin: boolean }) => `[nav admin=${admin}]` }));

import Page from "@/app/[company]/schedules/page";

const render = async (company: string) => renderToStaticMarkup(await Page({ params: Promise.resolve({ company }) }));
const fails = async (company: string) => { try { await render(company); return "rendered"; } catch (e) { return e instanceof Redirect ? `redirect ${e.to}` : e instanceof NotFound ? "notFound" : String(e); } };

beforeEach(() => {
  st.header = null; st.session = { loginId: "l1", isServerAdmin: false }; st.managed = []; st.open = []; st.moved = {};
});

describe("card #733 slice 2: the company schedule list page", () => {
  it("a member: the schedules they can open, as full-page links, and no Manage links", async () => {
    st.open = [ROWS[0]];
    const html = await render("acme");
    expect(html).toContain("Acme schedules");
    expect(html).toContain('href="/yosched/acme/icu/"');
    expect(html).not.toContain("ER");
    expect(html).not.toContain("data-manage");
  });
  it("a company administrator: every schedule (never a deleted one), Manage links, and Manage company", async () => {
    st.managed = [COMPANIES[0]]; st.open = [ROWS[0]];
    const html = await render("acme");
    expect(html).toContain('href="/yosched/admin/acme"');
    expect(html).toContain('href="/yosched/admin/acme/icu"');
    expect(html).toContain('href="/yosched/admin/acme/er"');
    expect(html).toContain('data-closed="er"');
    expect(html).not.toContain("Old");
  });
  it("a request that came through a schedule address is not found, before any read", async () => {
    st.header = "acme/icu"; st.open = [ROWS[0]];
    st.session = new Proxy({}, { get: () => { throw new Error("session read"); } });
    expect(await fails("staff")).toBe("notFound");
  });
  it("not signed in properly: sign-in, or the account page to finish setting up", async () => {
    st.session = { error: true };
    expect(await fails("acme")).toBe("redirect /login?relogin=1");
    st.session = { error: true, mustChangePassword: true };
    expect(await fails("acme")).toBe("redirect /account");
  });
  it("no access, unknown, or reserved: not found; an old address forwards for someone who can see it", async () => {
    st.open = [ROWS[0]];
    expect(await fails("other")).toBe("notFound");
    expect(await fails("nope")).toBe("notFound");
    expect(await fails("admin")).toBe("notFound");
    st.moved = { "acme-old": "c1", "other-old": "c2" };
    expect(await fails("acme-old")).toBe("redirect /acme/schedules");
    expect(await fails("other-old")).toBe("notFound");
  });
});
