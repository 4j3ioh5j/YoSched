import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { classifyAddress, isDirectoryPath, RESERVED_SEGMENTS } from "@/lib/address";
import { checkCompanyInput } from "@/lib/directory/company-admin";
import { validateDirectoryMeta } from "@/lib/backup/directory-meta";
import type { DirectoryPayload } from "@/lib/backup/directory";

// Card #733 slice 1: the Admin area by web address (/admin, /admin/server, /admin/<company>,
// /admin/<company>/<schedule>) and the Admin link in the top menu.

const lookups = vi.hoisted(() => ({ company: {} as Record<string, string>, schedule: {} as Record<string, string>, calls: [] as string[] }));
vi.mock("@/lib/directory/addresses", () => ({
  companyIdByAddress: async (slug: string) => { lookups.calls.push(`c:${slug}`); return lookups.company[slug] ?? null; },
  scheduleIdByAddress: async (companyId: string, slug: string) => { lookups.calls.push(`s:${companyId}/${slug}`); return lookups.schedule[`${companyId}/${slug}`] ?? null; },
}));
const pathname = vi.hoisted(() => ({ value: "/" }));
vi.mock("next/navigation", () => ({ usePathname: () => pathname.value }));
vi.mock("next-auth/react", () => ({ useSession: () => ({ data: { user: { name: "Alex Admin" } } }), signOut: async () => {} }));
vi.mock("@/app/backup-due-pill", () => ({ BackupDuePill: () => null }));
const info = vi.hoisted(() => ({ value: null as unknown, captured: null as unknown }));
vi.mock("@/app/schedule-providers", () => ({
  useScheduleInfo: () => info.value,
  ScheduleProviders: ({ info: i, children }: { info: unknown; children: unknown }) => { info.captured = i; return children; },
}));
const shell = vi.hoisted(() => ({ session: {} as Record<string, unknown>, companyAdmin: false as boolean | "throw" }));
vi.mock("@/lib/schedule-context", () => ({ resolveSchedule: async () => ({ id: "s1", schemaName: "s_s1" }) }));
vi.mock("@/lib/auth-guard", () => ({ getSession: async () => shell.session }));
vi.mock("@/lib/directory/logins", () => ({ schedulesForLogin: async () => [] }));

const ROOT = path.resolve(__dirname, "../../..");
const companies = [{ id: "c1", slug: "example-health", name: "Example Health" }, { id: "c2", slug: "sample-clinic", name: "Sample Clinic" }];
const schedules = [{ id: "s1", companyId: "c1", slug: "er", name: "ER" }, { id: "s3", companyId: "c2", slug: "front-desk", name: "Front Desk" }];
const o = { companies, schedules };

beforeEach(() => {
  lookups.company = {}; lookups.schedule = {}; lookups.calls = [];
  pathname.value = "/"; info.value = null; info.captured = null;
  shell.session = { loginId: "l1", isServerAdmin: false, permissions: [], groupName: "Staff" }; shell.companyAdmin = false;
});

describe("card #733: the Admin addresses run with no schedule", () => {
  it("/admin, /admin/server, a company's and a schedule's admin page are directory pages", () => {
    for (const p of ["/admin", "/admin/server", "/admin/example-health", "/admin/example-health/er"]) {
      expect(isDirectoryPath(p), p).toBe(true);
      expect(classifyAddress(p).kind, p).toBe("directory");
    }
  });
  it("nothing deeper, and no look-alike", () => {
    for (const p of ["/admin/a/b/c", "/adminx", "/admin/", "/admin/Bad_Slug"]) expect(isDirectoryPath(p), p).toBe(false);
    expect(classifyAddress("/admin/a/b/c").kind).not.toBe("schedule");
  });
  it("\"admin\" is never a company's address", () => {
    expect(RESERVED_SEGMENTS.has("admin")).toBe(true);
  });
});

describe("card #733: reserved company addresses", () => {
  it.each(["admin", "server"])("a company can't be made, renamed or imported as %s", (slug) => {
    expect(checkCompanyInput({ name: "Example", slug })).toEqual({ error: "That address is reserved. Choose another." });
  });
  it("an ordinary address still passes", () => {
    expect(checkCompanyInput({ name: "Example", slug: "example-health" })).toEqual({ name: "Example", slug: "example-health" });
  });
  const payload = (coSlug: string, retired: string[] = []): DirectoryPayload => ({
    format: 6,
    directory: {
      companies: [{ id: "c1", slug: coSlug, name: "Example", deletedAt: null }],
      schedules: [{ id: "s1", companyId: "c1", slug: "er", name: "ER", schemaName: "s_s1", deletedAt: null, deletedWithCompany: false }],
      companyAddresses: [{ slug: coSlug, companyId: "c1", live: true }, ...retired.map((slug) => ({ slug, companyId: "c1", live: false }))],
      scheduleAddresses: [{ companyId: "c1", slug: "er", scheduleId: "s1", live: true }],
    },
  } as unknown as DirectoryPayload);
  it("a logins backup (restore or rebuild) whose company uses a reserved address is refused before anything is written", () => {
    expect(() => validateDirectoryMeta(payload("example-health"))).not.toThrow();
    for (const slug of ["admin", "server"]) {
      expect(() => validateDirectoryMeta(payload(slug)), slug).toThrow(/reserved/);
      // Slice 2: an old (retired) reserved address is kept; it still forwards old links.
      expect(() => validateDirectoryMeta(payload("example-health", [slug])), `retired ${slug}`).not.toThrow();
    }
  });
  it("the rebuild validates the file first (before its first database call)", () => {
    const src = readFileSync(path.join(ROOT, "src/lib/directory/rebuild.ts"), "utf8");
    const body = src.slice(src.indexOf("export async function rebuildFromLoginsBackup"));
    expect(body.indexOf("validateDirectoryMeta(payload)")).toBeGreaterThan(0);
    expect(body.indexOf("validateDirectoryMeta(payload)")).toBeLessThan(body.indexOf("withRunClient("));
  });
});

describe("card #733: an admin address names a company and a schedule by their web addresses", () => {
  it("the current addresses: found, with no lookup", async () => {
    const { resolveAdminAddress } = await import("@/lib/directory/admin-address");
    expect(await resolveAdminAddress(o, "example-health")).toEqual({ kind: "found", company: companies[0] });
    expect(await resolveAdminAddress(o, "example-health", "er")).toEqual({ kind: "found", company: companies[0], schedule: schedules[0] });
    expect(lookups.calls).toEqual([]);
  });
  it("a company's old address forwards to its current one (with the schedule part kept)", async () => {
    const { resolveAdminAddress } = await import("@/lib/directory/admin-address");
    lookups.company["old-health"] = "c1";
    expect(await resolveAdminAddress(o, "old-health")).toEqual({ kind: "redirect", to: "/admin/example-health" });
    expect(await resolveAdminAddress(o, "old-health", "er")).toEqual({ kind: "redirect", to: "/admin/example-health/er" });
  });
  it("a schedule's old address forwards; both old at once forwards to both current ones", async () => {
    const { resolveAdminAddress } = await import("@/lib/directory/admin-address");
    lookups.company["old-health"] = "c1";
    lookups.schedule["c1/old-er"] = "s1";
    expect(await resolveAdminAddress(o, "example-health", "old-er")).toEqual({ kind: "redirect", to: "/admin/example-health/er" });
    expect(await resolveAdminAddress(o, "old-health", "old-er")).toEqual({ kind: "redirect", to: "/admin/example-health/er" });
  });
  it("an old address of a company this login doesn't manage is not found (its new address is never shown)", async () => {
    const { resolveAdminAddress } = await import("@/lib/directory/admin-address");
    lookups.company["old-other"] = "c-other";
    expect(await resolveAdminAddress(o, "old-other")).toEqual({ kind: "notFound" });
    expect(await resolveAdminAddress({ companies: [companies[0]], schedules }, "sample-clinic")).toEqual({ kind: "notFound" });
  });
  it("a schedule of another company, an unknown one, or an old address owned by another company's schedule is not found", async () => {
    const { resolveAdminAddress } = await import("@/lib/directory/admin-address");
    expect(await resolveAdminAddress(o, "example-health", "front-desk")).toEqual({ kind: "notFound" });
    expect(await resolveAdminAddress(o, "example-health", "nothing")).toEqual({ kind: "notFound" });
    lookups.schedule["c1/odd"] = "s3"; // a stale row naming another company's schedule never forwards
    expect(await resolveAdminAddress(o, "example-health", "odd")).toEqual({ kind: "notFound" });
  });
  it("a malformed address is not found without a lookup", async () => {
    const { resolveAdminAddress } = await import("@/lib/directory/admin-address");
    expect(await resolveAdminAddress(o, "Bad Slug")).toEqual({ kind: "notFound" });
    expect(await resolveAdminAddress(o, "example-health", "x/y")).toEqual({ kind: "notFound" });
    expect(lookups.calls).toEqual([]);
  });
  it("the old addresses by id lead to the address by name, only for a pair that belongs together", async () => {
    const { adminPathById } = await import("@/lib/directory/admin-address");
    expect(adminPathById(o)).toBe("/admin");
    expect(adminPathById(o, "c1")).toBe("/admin/example-health");
    expect(adminPathById(o, "c1", "s1")).toBe("/admin/example-health/er");
    expect(adminPathById(o, "c1", "s3")).toBeNull(); // s3 is c2's
    expect(adminPathById(o, "c-other")).toBeNull();
    expect(adminPathById(o, "c1", "s-none")).toBeNull();
  });
});

describe("card #733: the Admin link in the top menu", () => {
  const schedule = (admin: boolean) => ({ scheduleId: "s1", prefix: "/example-health/er", permissions: ["users:view"], groupName: "Admin", first: false, schedules: [], admin });
  const adminLink = (html: string) => html.match(/<a\b[^>]*href="\/yosched\/admin"[^>]*>Admin<\/a>/)?.[0];
  it("inside a schedule: shown for a server or company administrator, never for a schedule's own Admin group alone", async () => {
    const { NavHeader } = await import("@/app/nav-header");
    info.value = schedule(true);
    expect(adminLink(renderToStaticMarkup(createElement(NavHeader)))).toBeDefined();
    info.value = schedule(false);
    expect(adminLink(renderToStaticMarkup(createElement(NavHeader)))).toBeUndefined();
  });
  it("on a page with no schedule: shown only when the page says so", async () => {
    const { NavHeader } = await import("@/app/nav-header");
    expect(adminLink(renderToStaticMarkup(createElement(NavHeader)))).toBeUndefined();
    expect(adminLink(renderToStaticMarkup(createElement(NavHeader, { admin: true })))).toBeDefined();
  });
  it("it is the active item on the Admin pages", async () => {
    const { NavHeader } = await import("@/app/nav-header");
    pathname.value = "/admin/example-health";
    expect(adminLink(renderToStaticMarkup(createElement(NavHeader, { admin: true })))).toContain("bg-slate-700");
    pathname.value = "/account";
    expect(adminLink(renderToStaticMarkup(createElement(NavHeader, { admin: true })))).not.toContain("bg-slate-700");
  });
  it("the schedule's shell sets it from the directory: server administrator, or administrator of a company", async () => {
    vi.doMock("@/lib/directory/company-admin", async (orig) => ({
      ...(await orig<typeof import("@/lib/directory/company-admin")>()),
      isAnyCompanyAdmin: async () => { if (shell.companyAdmin === "throw") throw new Error("db down"); return shell.companyAdmin; },
    }));
    vi.resetModules();
    const { ScheduleShell } = await import("@/app/schedule-shell");
    const adminOf = async () => (await ScheduleShell({ address: "example-health/er", children: null }) as { props: { info: { admin: boolean } } }).props.info.admin;
    expect(await adminOf()).toBe(false);
    shell.companyAdmin = true;
    expect(await adminOf()).toBe(true);
    shell.companyAdmin = false; shell.session = { ...shell.session, isServerAdmin: true };
    expect(await adminOf()).toBe(true);
    shell.companyAdmin = "throw"; shell.session = { ...shell.session, isServerAdmin: false };
    expect(await adminOf()).toBe(false); // the link only shows; a failed read hides it
    vi.doUnmock("@/lib/directory/company-admin");
  });
  it("every page with no schedule that shows the menu passes it, from the one helper", () => {
    for (const f of ["src/app/account/page.tsx", "src/app/go/page.tsx", "src/app/schedules/page.tsx", "src/app/admin/page.tsx",
      "src/app/admin/server/page.tsx", "src/app/admin/[company]/page.tsx", "src/app/admin/[company]/[schedule]/page.tsx"]) {
      const s = readFileSync(path.join(ROOT, f), "utf8");
      for (const tag of s.match(/<NavHeader\b[^>]*\/>/g) ?? []) expect(tag, f).toMatch(/admin=\{/);
      expect(s, f).toMatch(/showsAdminLink\(|admin=\{true\}/);
    }
  });
  it("the schedule list no longer has its own Companies button", () => {
    const s = readFileSync(path.join(ROOT, "src/app/schedules/page.tsx"), "utf8");
    expect(s).not.toContain("data-manage-link");
    expect(s).not.toContain("/schedules/companies");
  });
  it("a company administrator with no schedule goes to Admin", () => {
    expect(readFileSync(path.join(ROOT, "src/app/go/page.tsx"), "utf8")).toContain('redirect("/admin")');
  });
});

describe("card #733: the Admin link helper", () => {
  it("server administrator: yes without a read; otherwise a company administrator; a failed read: no", async () => {
    const mod = await import("@/lib/directory/admin-link");
    expect(await mod.showsAdminLink("l1", true, async () => { throw new Error("never read"); })).toBe(true);
    expect(await mod.showsAdminLink("l1", false, async () => true)).toBe(true);
    expect(await mod.showsAdminLink("l1", false, async () => false)).toBe(false);
    expect(await mod.showsAdminLink("l1", false, async () => { throw new Error("db down"); })).toBe(false);
    expect(await mod.showsAdminLink(undefined, false, async () => true)).toBe(false);
  });
});
