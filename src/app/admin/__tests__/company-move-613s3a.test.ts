import { describe, expect, it, vi, beforeEach } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Card #613 slice 3a: the company page's "Move to another server" section (server administrators), the banner on
// every page of a frozen company's schedules, and the "Moving" tag on the company lists.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }), usePathname: () => "/admin/north" }));

const st = vi.hoisted(() => ({ move: null as null | { toName: string; toAddress: string }, signedIn: true }));
vi.mock("@/lib/schedule-context", () => ({ resolveSchedule: async () => ({ id: "s1" }) }));
vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => (st.signedIn ? { error: null, loginId: "l1", isServerAdmin: false, permissions: [], groupName: "G" } : { error: new Response(null, { status: 401 }) }),
}));
vi.mock("@/lib/directory/logins", () => ({ schedulesForLogin: async () => [] }));
vi.mock("@/lib/directory/admin-link", () => ({ showsAdminLink: async () => false }));
vi.mock("@/app/schedule-providers", () => ({ ScheduleProviders: ({ children }: { children: unknown }) => children }));
vi.mock("@/lib/directory/company-moves", () => ({ moveForSchedule: async () => st.move }));

const COMPANY = { id: "c1", slug: "north", name: "Example North" };
const SERVERS = [{ id: "os1", name: "South", address: "https://south.example.com" }, { id: "os2", name: "West", address: "https://west.example.com" }];
const FROZEN = { toName: "South", toAddress: "https://south.example.com", frozenAt: "2026-12-08T10:05:00.000Z", updatedAt: "2026-12-08T10:05:00.000Z", switched: false, toCompanySlug: null, movedAt: null };

beforeEach(() => { st.move = null; st.signedIn = true; });

describe("card #613 3a: the company page's move section", () => {
  it("offers the other servers and Freeze while the company is not frozen", async () => {
    const { CompanyMoveSection } = await import("@/app/admin/[company]/company-move");
    const html = renderToStaticMarkup(createElement(CompanyMoveSection, { company: COMPANY, move: null, servers: SERVERS }));
    expect(html).toContain("Move to another server");
    expect(html).toMatch(/<option value="os1"[^>]*>South \(https:\/\/south\.example\.com\)<\/option>/);
    expect(html).toContain('<option value="os2">West (https://west.example.com)</option>');
    expect(html).toContain("data-freeze-open");
    expect(html).not.toContain("data-unfreeze-open");
  });

  it("says to add the new server first when there is no other server", async () => {
    const { CompanyMoveSection } = await import("@/app/admin/[company]/company-move");
    const html = renderToStaticMarkup(createElement(CompanyMoveSection, { company: COMPANY, move: null, servers: [] }));
    expect(html).toContain("Add the new server under Servers first");
    expect(html).not.toContain("data-freeze-open");
  });

  it("the Freeze confirmation explains that everything in the company becomes read-only", async () => {
    const { CompanyMoveSection } = await import("@/app/admin/[company]/company-move");
    const html = renderToStaticMarkup(createElement(CompanyMoveSection, { company: COMPANY, move: null, servers: SERVERS, initialOpen: "freeze" }));
    expect(html).toContain("data-freeze-form");
    expect(html).toMatch(/read-only/);
    expect(html).toMatch(/Unfreeze/);
  });

  it("when frozen: where to, since when, Unfreeze, and the next steps; no picker", async () => {
    const { CompanyMoveSection } = await import("@/app/admin/[company]/company-move");
    const html = renderToStaticMarkup(createElement(CompanyMoveSection, { company: COMPANY, move: FROZEN, servers: SERVERS }));
    expect(html).toContain("Frozen for the move to South (https://south.example.com) since Tue 2026-12-08 10:05 UTC");
    expect(html).toContain("data-unfreeze-open");
    expect(html).toContain("Export for another server");
    expect(html).not.toContain("<select");
    expect(html).not.toContain("data-freeze-open");
  });

  it("the company page shows the section to server administrators only", async () => {
    const { CompanyView } = await import("@/app/admin/[company]/company-view");
    const base = { company: COMPANY, admins: [], schedules: [], move: null, servers: SERVERS };
    expect(renderToStaticMarkup(createElement(CompanyView, { ...base, isServerAdmin: true }))).toContain("data-company-move");
    expect(renderToStaticMarkup(createElement(CompanyView, { ...base, isServerAdmin: false }))).not.toContain("data-company-move");
  });
});

describe("card #613 3a: the Moving tag on the company lists", () => {
  it("marks a frozen company's row", async () => {
    const { companyCounts, companyRows } = await import("@/app/admin/list-rows");
    const { LinkList } = await import("@/app/admin/parts");
    const o = { companies: [COMPANY, { id: "c2", slug: "west", name: "Example West" }], schedules: [], admins: [] };
    const rows = companyRows(companyCounts(o, new Set(["c1"])));
    expect(rows.map((r) => r.tag ?? null)).toEqual(["Moving", null]);
    const html = renderToStaticMarkup(createElement(LinkList, { rows, empty: "none" }));
    expect(html.match(/data-row-tag="Moving"/g)?.length).toBe(1);
    // Without the set, no row is marked.
    expect(companyRows(companyCounts(o)).every((r) => !r.tag)).toBe(true);
  });
});

describe("card #613 3a: the banner on a frozen company's schedule pages", () => {
  it("says where the company is moving and that changes are paused", async () => {
    const { ScheduleShell } = await import("@/app/schedule-shell");
    st.move = { toName: "South", toAddress: "https://south.example.com" };
    const html = renderToStaticMarkup(await ScheduleShell({ address: "north/a", children: createElement("p", null, "page") }));
    expect(html).toContain("data-moving-banner");
    expect(html).toContain("This company is moving to South. Changes are paused.");
    expect(html).toContain("<p>page</p>");
  });

  it("is not there when the company is not frozen", async () => {
    const { ScheduleShell } = await import("@/app/schedule-shell");
    const html = renderToStaticMarkup(await ScheduleShell({ address: "north/a", children: createElement("p", null, "page") }));
    expect(html).not.toContain("data-moving-banner");
    expect(html).toContain("<p>page</p>");
  });
});
