import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { checkCompanyInput } from "@/lib/directory/company-admin";
import { validateDirectoryMeta } from "@/lib/backup/directory-meta";
import type { DirectoryPayload } from "@/lib/backup/directory";
import { COMPANY_PACKAGE_REFUSAL } from "@/lib/backup/tables";
import { firstRunLoginsText } from "@/lib/backup/first-run-text";

// Card #613 slice 1: the Admin home has a Servers section above Companies (server administrators only),
// both lists short with a dropdown and an All page when long; this server's own page (/admin/server)
// shows its name, address, id, counts and server administrators at the top.

class Redirect extends Error { constructor(public to: string) { super(`redirect ${to}`); } }
class NotFound extends Error { constructor() { super("not found"); } }
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Redirect(to); },
  notFound: () => { throw new NotFound(); },
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => "/admin",
}));
vi.mock("@/app/nav-header", () => ({ NavHeader: () => null }));
// Card #796 S5b: the Admin home reads its automatic backup notices (nothing to show here).
vi.mock("@/lib/backup/auto-notices", () => ({ autoBackupNotices: async () => ({ waitingForServerKey: false, off: [] }) }));
const session = vi.hoisted(() => ({ value: { loginId: "l1", isServerAdmin: true } as Record<string, unknown> }));
const overview = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async () => session.value }));
vi.mock("@/lib/directory/manage-overview", () => ({ manageOverview: async () => overview.value }));
vi.mock("@/lib/directory/logins", () => ({ schedulesForLogin: async () => [] }));
// The server's own data: read only after the server-administrator check (review #5267: never for anyone else).
const server = vi.hoisted(() => ({ calls: 0 }));
vi.mock("@/lib/directory/server-overview", () => ({
  thisServer: async () => {
    server.calls++;
    return { id: "a".repeat(24), name: "Main Server", admins: [
      { id: "l1", name: "Alex Admin", email: "user-1@example.com" },
      { id: "l7", name: "Blair Operator", email: "user-7@example.com" },
    ] };
  },
}));
const address = vi.hoisted(() => ({ value: "https://devbox-1.example" as string | null }));
vi.mock("@/lib/public-address", () => ({ publicAddress: () => (address.value ? { siteUrl: address.value } : null) }));
// Card #613 slice 2: the other servers (none here; their own tests are servers-other-613s2).
vi.mock("@/lib/directory/other-servers", async (orig) => ({ ...(await orig<typeof import("@/lib/directory/other-servers")>()), listOtherServers: async () => [] }));

const ROOT = path.resolve(__dirname, "../../../..");
const company = (i: number) => ({ id: `c${i}`, slug: `company-${String(i).padStart(2, "0")}`, name: `Company ${String(i).padStart(2, "0")}` });
function overviewWith(n: number) {
  const companies = Array.from({ length: n }, (_, i) => company(i + 1));
  return {
    companies,
    admins: [{ companyId: "c1", loginId: "l2", email: "user-2@example.com", name: "Casey Company" }],
    schedules: companies.map((c) => ({ id: `s${c.id}`, companyId: c.id, slug: "er", name: "ER", groups: [], access: [] })),
    rebuilding: [], deleted: [], erased: [], firstScheduleId: "s0", firstCompanyId: "c0",
  };
}
async function render(page: string) {
  const mod = (await import(`@/app/admin/${page}`)) as { default: () => Promise<React.ReactElement> };
  return renderToStaticMarkup(await mod.default());
}
const between = (html: string, from: string, to: string) => {
  const a = html.indexOf(from);
  const b = html.indexOf(to, a + 1);
  expect(a, from).toBeGreaterThan(-1);
  return html.slice(a, b < 0 ? undefined : b);
};

beforeEach(() => {
  session.value = { loginId: "l1", isServerAdmin: true };
  overview.value = overviewWith(2);
  server.calls = 0;
  address.value = "https://devbox-1.example";
});

describe("card #613: the Admin home", () => {
  it("a server administrator sees a Servers section before Companies, with this server's row, Server maintenance and All servers", async () => {
    const html = await render("page");
    const servers = html.indexOf("data-servers-section");
    const companies = html.indexOf("data-companies-section");
    expect(servers).toBeGreaterThan(-1);
    expect(companies).toBeGreaterThan(servers);
    const section = between(html, "data-servers-section", "data-companies-section");
    expect(section).toContain("Main Server");
    expect(section).toContain("This server");
    expect(section).toContain("https://devbox-1.example");
    expect(section).toContain("2 companies");
    expect(section).toContain("2 server administrators");
    expect(section).toContain('href="/yosched/admin/server"');
    expect(section).toContain("data-server-maintenance-link");
    expect(section).toContain('href="/yosched/admin/servers"');
    // Server maintenance moved off the Companies header.
    expect(html.slice(companies)).not.toContain("data-server-maintenance-link");
    expect(html.slice(companies)).toContain('href="/yosched/admin/companies"');
    expect(html.slice(companies)).toContain("data-new-company-open");
  });
  it("an unset public address says so", async () => {
    address.value = null;
    expect(between(await render("page"), "data-servers-section", "data-companies-section")).toContain("address not set");
  });
  it("a company administrator with two companies sees no Servers section, no maintenance link and no All servers; the server's data is never read", async () => {
    session.value = { loginId: "l2", isServerAdmin: false };
    const html = await render("page");
    for (const d of ["data-servers-section", "data-server-maintenance-link", "/admin/servers", "/admin/server\"", "Main Server", "data-new-company-open"]) expect(html, d).not.toContain(d);
    expect(html).toContain("data-companies-section");
    expect(html).toContain('href="/yosched/admin/companies"');
    expect(server.calls).toBe(0);
  });
  it("11 companies: 10 rows, a dropdown with all 11, and All companies (11)", async () => {
    overview.value = overviewWith(11);
    const html = await render("page");
    const list = html.slice(html.indexOf("data-companies-section"));
    const rows = list.match(/href="\/yosched\/admin\/company-\d\d"/g) ?? [];
    expect(rows).toHaveLength(10);
    expect(list).toContain("data-jump-menu");
    const menu = between(list, "data-jump-menu", "</form>");
    expect(menu.match(/<option value="\/admin\/company-\d\d"/g) ?? []).toHaveLength(11);
    expect(list).toContain("All companies (11)");
  });
  it("10 companies: 10 rows and no dropdown", async () => {
    overview.value = overviewWith(10);
    const list = (await render("page")).split("data-companies-section")[1];
    expect(list.match(/href="\/yosched\/admin\/company-\d\d"/g) ?? []).toHaveLength(10);
    expect(list).not.toContain("data-jump-menu");
    expect(list).toContain("All companies (10)");
  });
});

describe("card #613: All companies (/admin/companies)", () => {
  it("a server administrator sees every company", async () => {
    overview.value = overviewWith(12);
    const html = await render("companies/page");
    expect(html.match(/href="\/yosched\/admin\/company-\d\d"/g) ?? []).toHaveLength(12);
    expect(html).toContain('href="/yosched/admin"'); // the crumb back
    expect(html).not.toContain("data-jump-menu");
  });
  it("a company administrator sees only the companies they manage (what the overview gives them)", async () => {
    session.value = { loginId: "l2", isServerAdmin: false };
    overview.value = overviewWith(2);
    const html = await render("companies/page");
    expect(html.match(/href="\/yosched\/admin\/company-\d\d"/g) ?? []).toHaveLength(2);
    expect(server.calls).toBe(0);
  });
});

describe("card #613: All servers (/admin/servers)", () => {
  it("a server administrator sees this server's row", async () => {
    const html = await render("servers/page");
    expect(html).toContain("Main Server");
    expect(html).toContain("This server");
    expect(html).toContain('href="/yosched/admin/server"');
    expect(html).toContain('href="/yosched/admin"');
  });
  it("is not found for a company administrator, and the server's data is never read", async () => {
    session.value = { loginId: "l2", isServerAdmin: false };
    await expect(render("servers/page")).rejects.toBeInstanceOf(NotFound);
    expect(server.calls).toBe(0);
  });
});

describe("card #613: this server's page (/admin/server)", () => {
  it("the server's name is the title, then its address, id, counts and server administrators; crumbs Admin › Servers › name", async () => {
    overview.value = overviewWith(3);
    const html = await render("server/page");
    const head = between(html, "data-server-header", "data-server-identity");
    expect(head).toMatch(/<h1[^>]*>Main Server<\/h1>/);
    expect(head).toContain("This server");
    expect(head).toContain("https://devbox-1.example");
    expect(head).toContain("a".repeat(24));
    expect(head).toContain("3 companies");
    expect(head).toContain("3 schedules");
    const admins = between(head, "data-server-admins", "</ul>");
    expect(admins).toContain("Alex Admin");
    expect(admins).toContain("user-1@example.com");
    expect(admins).toContain("Blair Operator");
    expect(admins).toContain("user-7@example.com");
    const crumbs = between(html, 'aria-label="Where you are"', "</nav>");
    expect(crumbs).toContain('href="/yosched/admin"');
    expect(crumbs).toContain('href="/yosched/admin/servers"');
    expect(crumbs).toContain("Main Server");
    // The existing panels still follow, in order.
    expect(html).toMatch(/data-server-header[\s\S]*data-server-identity[\s\S]*data-server-security[\s\S]*data-server-backup[\s\S]*data-logins-backup[\s\S]*data-server-tools/);
  });
  it("is not found for a company administrator, and the server's data is never read", async () => {
    session.value = { loginId: "l2", isServerAdmin: false };
    await expect(render("server/page")).rejects.toBeInstanceOf(NotFound);
    expect(server.calls).toBe(0);
  });
  it("a rename refreshes the page, so the title and crumbs show the saved name", () => {
    const src = readFileSync(path.join(ROOT, "src/app/admin/server/server-settings.tsx"), "utf8");
    expect(src).toMatch(/router\.refresh\(\)/);
  });
});

describe("card #613: servers and companies are reserved company addresses", () => {
  it.each(["servers", "companies"])("a company can't be made, renamed or imported as %s", (slug) => {
    expect(checkCompanyInput({ name: "Example", slug })).toEqual({ error: "That address is reserved. Choose another." });
  });
  const payload = (coSlug: string, opts: { retired?: string[]; deleted?: boolean; erased?: string[] } = {}): DirectoryPayload => ({
    format: 7,
    directory: {
      companies: [{ id: "c1", slug: coSlug, name: "Example", deletedAt: opts.deleted ? "2026-12-01T10:00:00.000Z" : null }],
      schedules: [{ id: "s1", companyId: "c1", slug: "er", name: "ER", schemaName: "s_s1", deletedAt: opts.deleted ? "2026-12-01T10:00:00.000Z" : null, deletedWithCompany: !!opts.deleted }],
      companyAddresses: [{ slug: coSlug, companyId: "c1", live: true }, ...(opts.retired ?? []).map((slug) => ({ slug, companyId: "c1", live: false }))],
      scheduleAddresses: [{ companyId: "c1", slug: "er", scheduleId: "s1", live: true }],
      erased: {
        companies: (opts.erased ?? []).map((slug, i) => ({ id: `e${i}`, slug, name: "Gone", deletedAt: "2026-11-01T10:00:00.000Z", erasedAt: "2026-12-01T10:00:00.000Z" })),
        schedules: [],
        companyAddresses: (opts.erased ?? []).map((slug, i) => ({ slug, companyId: `e${i}` })),
        scheduleAddresses: [],
      },
    },
  } as unknown as DirectoryPayload);
  it.each(["servers", "companies"])("a server backup with a company (live or deleted) at %s is refused, naming the reserved words", (slug) => {
    expect(() => validateDirectoryMeta(payload(slug))).toThrow(/reserved by YoSched \(admin, server, servers or companies\)/);
    expect(() => validateDirectoryMeta(payload(slug, { deleted: true }))).toThrow(/reserved/);
  });
  it.each(["servers", "companies"])("an old (retired) address %s, or an erased company's, is kept: it only reserves or forwards", (slug) => {
    expect(() => validateDirectoryMeta(payload("example-health"))).not.toThrow();
    expect(() => validateDirectoryMeta(payload("example-health", { retired: [slug] }))).not.toThrow();
    expect(() => validateDirectoryMeta(payload("example-health", { erased: [slug] }))).not.toThrow();
  });
});

describe("card #613: messages name this server's page", () => {
  it("company package refusals and the first-run text point to Admin › Servers", () => {
    expect(COMPANY_PACKAGE_REFUSAL).toContain("this server's page under Admin › Servers");
    expect(COMPANY_PACKAGE_REFUSAL).not.toContain("Server maintenance page");
    const pkg = readFileSync(path.join(ROOT, "src/lib/directory/schedule-package.ts"), "utf8");
    expect(pkg).toContain("Import it as a new company on this server's page under Admin › Servers.");
    expect(pkg).not.toContain("Server maintenance page");
    expect(firstRunLoginsText({ skippedEntities: 3 })).toContain("this server's page under Admin › Servers");
  });
});

describe("card #613: server pages call no function of a client module", () => {
  it("every Admin page imports only components from parts.tsx (adminHref and ADMIN_PATH come from admin-path.ts)", () => {
    const pages: string[] = [];
    const walk = (d: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory() && e.name !== "__tests__") walk(p); else if (e.name === "page.tsx" || e.name === "server-header.tsx") pages.push(p); } };
    walk(path.join(ROOT, "src/app/admin"));
    expect(pages.length).toBeGreaterThanOrEqual(6);
    for (const p of pages) {
      const src = readFileSync(p, "utf8");
      expect(src.startsWith('"use client"'), p).toBe(false);
      for (const m of src.matchAll(/import \{([^}]*)\} from "[./]+\/parts"/g)) {
        for (const name of m[1].split(",").map((x) => x.trim()).filter(Boolean)) expect(name, `${p}: ${name}`).toMatch(/^(type )?[A-Z]/);
      }
    }
  });
});
