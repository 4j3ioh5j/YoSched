import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

// Card #613 slice 2: the Servers section lists this server first, then the other servers added here (by name), each
// with its address and an Open link to its own Admin page (a new tab, no opener, no referrer). "Add server" sits
// beside the heading. The All servers page also has Edit and Remove for each other server (never for this one).
// Only server administrators see any of it; nobody else's request reads the list.

class Redirect extends Error { constructor(public to: string) { super(`redirect ${to}`); } }
class NotFound extends Error { constructor() { super("not found"); } }
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Redirect(to); },
  notFound: () => { throw new NotFound(); },
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => "/admin",
}));
vi.mock("@/app/nav-header", () => ({ NavHeader: () => null }));
vi.mock("@/lib/backup/auto-notices", () => ({ autoBackupNotices: async () => ({ waitingForServerKey: false, off: [] }) }));
const session = vi.hoisted(() => ({ value: { loginId: "l1", isServerAdmin: true } as Record<string, unknown> }));
const overview = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async () => session.value }));
vi.mock("@/lib/directory/manage-overview", () => ({ manageOverview: async () => overview.value }));
vi.mock("@/lib/directory/logins", () => ({ schedulesForLogin: async () => [] }));
vi.mock("@/lib/directory/server-overview", () => ({
  thisServer: async () => ({ id: "a".repeat(24), name: "Main Server", admins: [{ id: "l1", name: "Alex Admin", email: "user-1@example.com" }] }),
}));
vi.mock("@/lib/public-address", () => ({ publicAddress: () => ({ origin: "https://devbox-1.example", siteUrl: "https://devbox-1.example/yosched" }) }));
const others = vi.hoisted(() => ({ value: [] as { id: string; name: string; address: string; createdAt: Date; updatedAt: Date }[], calls: 0 }));
vi.mock("@/lib/directory/other-servers", async (orig) => ({
  ...(await orig<typeof import("@/lib/directory/other-servers")>()),
  listOtherServers: async () => { others.calls++; return others.value; },
}));

const company = (i: number) => ({ id: `c${i}`, slug: `company-${i}`, name: `Company ${i}` });
function overviewWith(n: number) {
  const companies = Array.from({ length: n }, (_, i) => company(i + 1));
  return {
    companies, admins: [], schedules: companies.map((c) => ({ id: `s${c.id}`, companyId: c.id, slug: "er", name: "ER", groups: [], access: [] })),
    rebuilding: [], deleted: [], erased: [], firstScheduleId: "s0", firstCompanyId: "c0",
  };
}
const other = (i: number, name: string) => ({ id: `os${i}`, name, address: `https://${name.toLowerCase().replace(/\s/g, "-")}.example.com`, createdAt: new Date("2026-12-07T10:00:00Z"), updatedAt: new Date(`2026-12-07T11:00:0${i}Z`) });
async function render(page: string) {
  const mod = (await import(`@/app/admin/${page}`)) as { default: () => Promise<React.ReactElement> };
  return renderToStaticMarkup(await mod.default());
}
const section = (html: string) => {
  const a = html.indexOf("data-servers-section");
  expect(a).toBeGreaterThan(-1);
  const b = html.indexOf("data-companies-section", a);
  return html.slice(a, b < 0 ? undefined : b);
};

beforeEach(() => {
  session.value = { loginId: "l1", isServerAdmin: true };
  overview.value = overviewWith(2);
  others.value = [other(2, "East"), other(1, "West")]; // as listOtherServers reads them: by name
  others.calls = 0;
});

describe("card #613 slice 2: other servers on the Admin home", () => {
  it("lists this server first, then the others by name, each with its address and an Open link to its own Admin page", async () => {
    const s = section(await render("page"));
    const me = s.indexOf(">Main Server<"), east = s.indexOf(">East<"), west = s.indexOf(">West<");
    expect(me).toBeGreaterThan(-1);
    expect(east).toBeGreaterThan(me);
    expect(west).toBeGreaterThan(east);
    expect(s).toContain("https://east.example.com");
    expect(s).toMatch(/<a[^>]*href="https:\/\/east\.example\.com\/yosched\/admin"[^>]*>/);
    for (const a of s.match(/<a[^>]*href="https:\/\/(east|west)\.example\.com[^"]*"[^>]*>/g) ?? []) {
      expect(a).toContain('target="_blank"');
      expect(a).toContain('rel="noopener noreferrer"');
    }
    expect((s.match(/<a[^>]*href="https:\/\/(east|west)\.example\.com\/yosched\/admin"/g) ?? []).length).toBe(2);
    expect(s).toContain("All servers (3)");
    expect(s).toContain("Other servers are links only. Each one is signed in to at its own address.");
  });

  it("has Add server beside the heading, and no Edit or Remove on the home", async () => {
    const s = section(await render("page"));
    expect(s).toContain("data-add-server-open");
    expect(s).not.toContain("data-edit-server");
    expect(s).not.toContain("data-remove-server");
  });

  it("a company administrator sees none of it, and the list is never read", async () => {
    session.value = { loginId: "l2", isServerAdmin: false };
    const html = await render("page");
    for (const d of ["data-servers-section", "data-add-server-open", "east.example.com"]) expect(html, d).not.toContain(d);
    expect(others.calls).toBe(0);
  });

  it("with no other servers, only this server's row", async () => {
    others.value = [];
    const s = section(await render("page"));
    expect(s).toContain("Main Server");
    expect(s).toContain("All servers (1)");
  });
});

describe("card #613 slice 2: the All servers page", () => {
  it("lists every server, with Add server, and Edit and Remove for each other server only", async () => {
    const html = await render("servers/page");
    expect(html).toContain("Main Server");
    expect(html).toContain("data-add-server-open");
    expect((html.match(/data-edit-server="os\d"/g) ?? []).sort()).toEqual(['data-edit-server="os1"', 'data-edit-server="os2"']);
    expect((html.match(/data-remove-server="os\d"/g) ?? []).sort()).toEqual(['data-remove-server="os1"', 'data-remove-server="os2"']);
    expect(html).toMatch(/<a[^>]*href="https:\/\/west\.example\.com\/yosched\/admin"[^>]*target="_blank"[^>]*>|<a[^>]*target="_blank"[^>]*href="https:\/\/west\.example\.com\/yosched\/admin"[^>]*>/);
  });

  it("is not found for a company administrator, before the list is read", async () => {
    session.value = { loginId: "l2", isServerAdmin: false };
    await expect(render("servers/page")).rejects.toBeInstanceOf(NotFound);
    expect(others.calls).toBe(0);
  });
});
