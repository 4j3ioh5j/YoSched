import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { classifyAddress, isDirectoryPath } from "@/lib/address";

// Card #719 slice 1: the companies page is split into three pages (companies, a company, a schedule),
// with real buttons, a label on every field and a file chooser that looks like a button.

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
const mine = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async () => session.value }));
vi.mock("@/lib/directory/manage-overview", () => ({ manageOverview: async () => overview.value }));
// Card #613: the Servers section and this server's page read the server's own data.
vi.mock("@/lib/directory/server-overview", () => ({ thisServer: async () => ({ id: "a".repeat(24), name: "Main Server", admins: [{ id: "l1", name: "Alex Admin", email: "user-1@example.com" }] }) }));
// Card #613 slice 2: the Admin home also lists the other servers (none here).
vi.mock("@/lib/directory/other-servers", async (orig) => ({ ...(await orig<typeof import("@/lib/directory/other-servers")>()), listOtherServers: async () => [] }));
vi.mock("@/lib/directory/logins", () => ({ schedulesForLogin: async () => mine.value }));
const stranded = vi.hoisted(() => ({ value: [] as unknown[], calls: [] as string[][] }));
vi.mock("@/lib/directory/delete", () => ({ strandedLogins: async (ids: string[]) => { stranded.calls.push(ids); return stranded.value; } }));
// Card #733: old (retired) web addresses, as company_addresses / schedule_addresses hold them.
const retired = vi.hoisted(() => ({ company: {} as Record<string, string>, schedule: {} as Record<string, string> }));
vi.mock("@/lib/directory/addresses", () => ({
  companyIdByAddress: async (slug: string) => retired.company[slug] ?? null,
  scheduleIdByAddress: async (companyId: string, slug: string) => retired.schedule[`${companyId}/${slug}`] ?? null,
}));

const ROOT = path.resolve(__dirname, "../../../..");
const companies = [
  { id: "c1", slug: "example-health", name: "Example Health" },
  { id: "c2", slug: "sample-clinic", name: "Sample Clinic" },
];
const groups = [{ id: "g1", name: "Administrator" }, { id: "g3", name: "Staff" }];
function fullOverview() {
  return {
    companies,
    admins: [{ companyId: "c1", loginId: "l1", email: "user-1@example.com", name: "Alex Admin" }],
    schedules: [
      { id: "s1", companyId: "c1", slug: "er", name: "Emergency Room", groups, access: [
        { userId: "u1", loginId: "l1", email: "user-1@example.com", name: "Alex Admin", groupName: "Administrator", isActive: true },
        { userId: "u3", loginId: "l3", email: "user-3@example.com", name: "Casey Doctor", groupName: "Staff", isActive: true },
      ] },
      { id: "s3", companyId: "c2", slug: "front-desk", name: "Front Desk", groups, access: [] },
    ],
    rebuilding: [{ id: "s9", companyId: "c1", companyName: "Example Health", slug: "old", name: "Old" }],
    deleted: [] as unknown[],
    firstScheduleId: "s0" as string | null,
    firstCompanyId: "c0" as string | null,
  };
}
const mineRow = (id: string, companyId: string, companySlug: string, slug: string, canBackUp: boolean) =>
  ({ id, companyId, companySlug, slug, name: slug, schemaName: `s_${id}`, status: "ready", canBackUp });

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- each page takes its own params shape
const PAGES: Record<string, () => Promise<{ default: (p: { params: Promise<any> }) => Promise<React.ReactElement> }>> = {
  "page": () => import("@/app/admin/page"),
  "server/page": () => import("@/app/admin/server/page"),
  "[company]/page": () => import("@/app/admin/[company]/page"),
  "[company]/[schedule]/page": () => import("@/app/admin/[company]/[schedule]/page"),
  // Card #733: the old addresses by ids forward.
  "old": () => import("@/app/schedules/companies/page"),
  "old/[companyId]": () => import("@/app/schedules/companies/[companyId]/page"),
  "old/[companyId]/[scheduleId]": () => import("@/app/schedules/companies/[companyId]/[scheduleId]/page"),
};
async function render(page: string, params: Record<string, string> = {}): Promise<string> {
  const mod = await PAGES[page]();
  const el = await mod.default({ params: Promise.resolve(params) });
  return renderToStaticMarkup(el);
}

/** Every visible input, select and textarea sits inside a <label> (the label is above it). */
function unlabeled(html: string): string[] {
  const bad: string[] = [];
  const re = /<(input|select|textarea)\b[^>]*>/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html))) {
    if (/type="hidden"/.test(m[0])) continue;
    // A picker's own input is never shown (class "hidden", aria-hidden): its button is what people see.
    if (/class="hidden"/.test(m[0]) && /aria-hidden="true"/.test(m[0])) continue;
    const before = html.slice(0, m.index);
    if (before.lastIndexOf("<label") <= before.lastIndexOf("</label>")) bad.push(m[0]);
  }
  return bad;
}
/** Every <button> is a box (a background or a border, and rounded corners). */
const unboxed = (html: string) => (html.match(/<button\b[^>]*>/g) ?? []).filter((b) => !/class="[^"]*\brounded/.test(b) || !/class="[^"]*\b(bg-|border)/.test(b));
/** A file input is never the browser's bare "Choose File / No file chosen". */
const bareFile = (html: string) => (html.match(/<input\b[^>]*type="file"[^>]*>/g) ?? []).filter((i) => !(/class="hidden"/.test(i) && /aria-hidden="true"/.test(i)) && (!/\bsr-only\b/.test(i) || !/aria-label="[^"]+"/.test(i)));

function expectTidy(html: string) {
  expect(unlabeled(html)).toEqual([]);
  expect(unboxed(html)).toEqual([]);
  expect(bareFile(html)).toEqual([]);
  expect(html).not.toContain("<summary");
}

beforeEach(() => {
  session.value = { loginId: "l1", isServerAdmin: true };
  overview.value = fullOverview();
  mine.value = [mineRow("s1", "c1", "example-health", "er", true)];
  stranded.value = []; stranded.calls = [];
  retired.company = {}; retired.schedule = {};
});

describe("card #719: the new pages' addresses run with no schedule", () => {
  it("the companies, company and schedule pages are directory pages", () => {
    for (const p of ["/schedules/companies", "/schedules/companies/c1", "/schedules/companies/c1/s1", "/schedules/manage"]) {
      expect(isDirectoryPath(p), p).toBe(true);
      expect(classifyAddress(p).kind, p).toBe("directory");
    }
  });
  it("only that folder: a look-alike prefix is not a directory page", () => {
    expect(isDirectoryPath("/schedules/companiesx")).toBe(false);
    expect(isDirectoryPath("/schedules/companies/c1/s1/extra")).toBe(false);
  });
});

describe("card #719: the companies page", () => {
  it("/admin lists every managed company, each linking to its page by web address, with New company and Server maintenance", async () => {
    const html = await render("page");
    expect(html).toContain('href="/yosched/admin/example-health"');
    expect(html).toContain('href="/yosched/admin/sample-clinic"');
    expect(html).toContain('href="/yosched/admin/server"');
    for (const d of ["data-new-company-open", "data-server-maintenance-link"]) expect(html, d).toContain(d);
    // Card #733: the server tools moved to /admin/server.
    for (const d of ["data-rebuild-open", "data-import-company-open", "data-rebuilding", "data-server-tools"]) expect(html, d).not.toContain(d);
    expectTidy(html);
  });
  it("/admin/server has the server tools and the unfinished rebuilds, and no company list", async () => {
    const html = await render("server/page");
    for (const d of ["data-rebuild-open", "data-import-company-open", "data-rebuilding=\"s9\"", "data-server-tools"]) expect(html, d).toContain(d);
    expect(html).not.toContain("data-new-company-open");
    expect(html).not.toContain('href="/yosched/admin/example-health"');
    expect(html).toContain('href="/yosched/admin"'); // the crumb back
    expectTidy(html);
  });
  it("a company administrator sees no server tools and no Server maintenance; /admin/server is not found; with one company they go straight to it", async () => {
    session.value = { loginId: "l2", isServerAdmin: false };
    const html = await render("page");
    for (const d of ["data-new-company", "data-rebuild", "data-import-company", "data-rebuilding", "data-server-maintenance-link", "/admin/server"]) expect(html, d).not.toContain(d);
    await expect(render("server/page")).rejects.toBeInstanceOf(NotFound);
    overview.value = { ...fullOverview(), companies: [companies[0]], rebuilding: [] };
    await expect(render("page")).rejects.toMatchObject({ to: "/admin/example-health" });
  });
  it("a server administrator with no company yet still reaches the pages (New company, server tools); anyone else goes on", async () => {
    overview.value = { companies: [], admins: [], schedules: [], rebuilding: [], deleted: [], firstScheduleId: null, firstCompanyId: null };
    const html = await render("page");
    expect(html).toContain("data-new-company-open");
    expect(html).toContain("data-server-maintenance-link");
    expect(html).toContain("No companies yet.");
    expect(await render("server/page")).toContain("data-rebuild-open");
    session.value = { loginId: "l2", isServerAdmin: false };
    await expect(render("page")).rejects.toMatchObject({ to: "/go" });
    await expect(render("server/page")).rejects.toMatchObject({ to: "/go" });
  });
  it("the old manage address leads to /admin", async () => {
    const mod = await import("@/app/schedules/manage/page");
    await expect(mod.default()).rejects.toMatchObject({ to: "/admin" });
  });
});

describe("card #719: a company's page", () => {
  it("shows only that company's schedules, each linking to its own page", async () => {
    const html = await render("[company]/page", { company: "example-health" });
    expect(html).toContain('href="/yosched/admin/example-health/er"');
    expect(html).not.toContain("Front Desk");
    expect(html).toContain("data-new-schedule-open");
    expect(html).toContain("data-import-schedule-open");
    expect(html).toContain("data-export-company-open");
    expectTidy(html);
  });
  it("its open forms are tidy too (labels, buttons, file chooser)", async () => {
    const { CompanyView } = await import("@/app/admin/[company]/company-view");
    const o = fullOverview();
    for (const open of ["new-schedule", "import-schedule", "rename-company", "export-company", "restore-company"]) {
      const html = renderToStaticMarkup(createElement(CompanyView, { isServerAdmin: true, company: companies[0], admins: o.admins,
        schedules: [{ id: "s1", slug: "er", name: "Emergency Room", people: 2 }], initialOpen: open }));
      expectTidy(html);
      expect(html, open).toContain(`data-${open}-form`);
    }
  });
  it("card #753 D2: Restore this company is offered to its administrators and Server Admins, and says what each level's restore does with sign-in", async () => {
    const { CompanyView } = await import("@/app/admin/[company]/company-view");
    const o = fullOverview();
    const page = (isServerAdmin: boolean, initialOpen: string | null) => renderToStaticMarkup(createElement(CompanyView, { isServerAdmin, company: companies[0], admins: o.admins,
      schedules: [{ id: "s1", slug: "er", name: "Emergency Room", people: 2 }], initialOpen }));
    for (const sa of [true, false]) expect(page(sa, null)).toContain("data-restore-company-open");
    const sa = page(true, "restore-company"), ca = page(false, "restore-company");
    expect(sa).toContain("comes back too, for people who belong to this company alone");
    expect(ca).toContain("never changed by a company administrator&#x27;s restore");
    for (const html of [sa, ca]) {
      expect(html).toContain("a safety copy of the company as it is now is saved");
      // Restore stays off until the file is checked.
      expect(html).toMatch(/<button[^>]*type="submit"[^>]*disabled=""[^>]*>Restore<\/button>/);
    }
  });
  it("administrators are added and removed, and the company renamed, only by a server administrator", async () => {
    let html = await render("[company]/page", { company: "example-health" });
    for (const d of ["data-add-admin", "data-remove-admin", "data-rename-company-open"]) expect(html, d).toContain(d);
    session.value = { loginId: "l2", isServerAdmin: false };
    html = await render("[company]/page", { company: "example-health" });
    for (const d of ["data-add-admin", "data-remove-admin", "data-rename-company-open"]) expect(html, d).not.toContain(d);
  });
  it("a company this login does not manage is not found", async () => {
    await expect(render("[company]/page", { company: "other-co" })).rejects.toBeInstanceOf(NotFound);
  });
});

describe("card #719: a schedule's page", () => {
  it("shows who has access, with Remove access buttons, and the schedule's actions", async () => {
    const html = await render("[company]/[schedule]/page", { company: "example-health", schedule: "er" });
    expect(html).toContain("Casey Doctor");
    expect(html).toContain("data-revoke");
    for (const d of ["data-grant-open", "data-rename-schedule-open", "data-copy-schedule-open", "data-export-schedule-open"]) expect(html, d).toContain(d);
    expect(html).toContain('href="/yosched/example-health/er/"');
    expectTidy(html);
  });
  it("its open forms are tidy too", async () => {
    const { ScheduleView } = await import("@/app/admin/[company]/[schedule]/schedule-view");
    const s = fullOverview().schedules[0];
    for (const open of ["grant", "rename-schedule", "copy-schedule", "export-schedule"]) {
      const html = renderToStaticMarkup(createElement(ScheduleView, { isServerAdmin: true, company: companies[0], schedule: s, canOpen: true, canCopy: true, initialOpen: open }));
      expectTidy(html);
      expect(html, open).toContain(`data-${open}-form`);
    }
  });
  it("Make a copy only for a schedule this login can back up; Open only for one it can open", async () => {
    mine.value = [mineRow("s1", "c1", "example-health", "er", false)];
    let html = await render("[company]/[schedule]/page", { company: "example-health", schedule: "er" });
    expect(html).not.toContain("data-copy-schedule");
    mine.value = [];
    html = await render("[company]/[schedule]/page", { company: "example-health", schedule: "er" });
    expect(html).not.toContain("data-open-schedule");
  });
  it("a new login's name is asked only of a server administrator", async () => {
    const { ScheduleView } = await import("@/app/admin/[company]/[schedule]/schedule-view");
    const s = fullOverview().schedules[0];
    const as = (isServerAdmin: boolean) => renderToStaticMarkup(createElement(ScheduleView, { isServerAdmin, company: companies[0], schedule: s, canOpen: true, canCopy: true, initialOpen: "grant" }));
    expect(as(true)).toContain('name="name"');
    expect(as(false)).not.toContain('name="name"');
  });
  it("a schedule of another company, or one not managed, is not found", async () => {
    await expect(render("[company]/[schedule]/page", { company: "example-health", schedule: "front-desk" })).rejects.toBeInstanceOf(NotFound);
    await expect(render("[company]/[schedule]/page", { company: "example-health", schedule: "nothing" })).rejects.toBeInstanceOf(NotFound);
  });
});

describe("card #719: the companies-page tools", () => {
  it("the import and rebuild forms are tidy when open", async () => {
    const { CompaniesView } = await import("@/app/admin/companies-view");
    const o = fullOverview();
    for (const open of ["new-company", "import-company", "rebuild"]) {
      const html = renderToStaticMarkup(createElement(CompaniesView, { view: open === "new-company" ? "admin" : "server", isServerAdmin: true, companies: o.companies.map((c) => ({ ...c, schedules: 1, admins: 1 })), rebuilding: o.rebuilding, initialOpen: open }));
      expectTidy(html);
      expect(html, open).toContain(`data-${open}-form`);
    }
  });
});

describe("card #719: no page keeps the old forms", () => {
  it("the old one-page form and the make/copy forms on the schedule list are gone", () => {
    expect(existsSync(path.join(ROOT, "src/app/schedules/manage/manage-access.tsx"))).toBe(false);
    const list = readFileSync(path.join(ROOT, "src/app/schedules/page.tsx"), "utf8");
    expect(list).not.toContain("ScheduleAdmin");
    expect(readFileSync(path.join(ROOT, "src/app/go/page.tsx"), "utf8")).toContain('redirect("/admin")');
  });
});

describe("card #719: a reopened import box starts fresh", () => {
  // Review follow-up: Check file → Cancel → reopen showed the old package's check result beside an
  // empty file chooser. Every open, switch and close goes through show(), which drops the result.
  it.each([
    ["src/app/admin/[company]/company-view.tsx", "setChecked(null)"],
    ["src/app/admin/companies-view.tsx", "setCompanyChecked(null)"],
  ])("%s clears the check result whenever the open panel changes", (file, clear) => {
    const src = readFileSync(path.join(ROOT, file), "utf8");
    expect(src).toMatch(new RegExp(`const show = \\(o: Open\\) => \\{ ${clear.replace(/[()]/g, "\\$&")};[^}]* setOpen\\(o\\); \\};`));
    expect(src.match(/setOpen\(/g)?.length).toBe(1); // only show() sets the open panel
  });
});

// Card #719 slice 2a: delete a schedule or a company, the Deleted list, Restore.
const deletedRows = [
  { kind: "company", id: "c5", companyId: "c5", companyName: "Old Clinic", name: "Old Clinic", slug: "old-clinic", deletedAt: "2026-12-05T22:40:31.000Z", withCompany: false, schedules: ["Days", "Nights"], backupSchedules: [] },
  { kind: "schedule", id: "s7", companyId: "c1", companyName: "Example Health", name: "Night Shift", slug: "nights", deletedAt: "2026-12-04T08:05:00.000Z", withCompany: false, schedules: [], backupSchedules: [] },
];
const people = [
  { loginId: "l1", name: "Alex Admin", email: "user-1@example.com" },
  { loginId: "l3", name: "Casey Doctor", email: "user-3@example.com" },
];
const src = (f: string) => readFileSync(path.join(ROOT, "src/app/admin", f), "utf8");
const SCHEDULE_VIEW = "[company]/[schedule]/schedule-view.tsx";
const COMPANY_VIEW = "[company]/company-view.tsx";
const FIRST_SCHEDULE = "This is the server's first schedule. It holds the server's sign-in and backup settings, so it can't be deleted.";
/** The final "yes" button of the open delete box. */
const finalButton = (html: string, label: string) => (html.match(/<button\b[^>]*type="submit"[^>]*>[^<]*<\/button>/g) ?? []).find((b) => b.includes(label));

describe("card #719 2a: the typed name and the time", () => {
  it("the delete button is enabled only by the name typed exactly", async () => {
    const { nameMatches } = await import("@/app/admin/deleting");
    expect(nameMatches("Emergency Room", "Emergency Room")).toBe(true);
    expect(nameMatches("emergency room", "Emergency Room")).toBe(false);
    expect(nameMatches("Emergency Room ", "Emergency Room")).toBe(false);
    expect(nameMatches(" Emergency Room", "Emergency Room")).toBe(false);
    expect(nameMatches("Emergency", "Emergency Room")).toBe(false);
    expect(nameMatches("", "")).toBe(false);
  });
  it("when it was deleted: weekday, date and 24-hour time, with the zone", async () => {
    const { formatWhen } = await import("@/app/admin/deleting");
    expect(formatWhen("2026-12-05T22:40:31.000Z", "UTC")).toBe("Sat 2026-12-05 22:40 UTC");
    expect(formatWhen("2026-12-06T00:05:00.000Z", "UTC")).toBe("Sun 2026-12-06 00:05 UTC");
    expect(formatWhen("2026-12-06T00:05:00.000Z", "America/New_York")).toBe("Sat 2026-12-05 19:05 EST");
    expect(formatWhen("not a date", "UTC")).toBe("");
  });
});

describe("card #719 2a: Delete schedule", () => {
  it("every administrator of the company sees it; the people left with no schedule come from this schedule", async () => {
    session.value = { loginId: "l1", isServerAdmin: false };
    const html = await render("[company]/[schedule]/page", { company: "example-health", schedule: "er" });
    expect(html).toContain("data-delete-schedule-open");
    expect(html).not.toContain(FIRST_SCHEDULE);
    expect(stranded.calls).toEqual([["s1"]]);
  });
  it("the first schedule has no Delete; a plain line says why", async () => {
    overview.value = { ...fullOverview(), firstScheduleId: "s1", firstCompanyId: "c1" };
    const html = await render("[company]/[schedule]/page", { company: "example-health", schedule: "er" });
    expect(html).not.toContain("data-delete-schedule");
    expect(html.replace(/&#x27;/g, "'")).toContain(FIRST_SCHEDULE);
    expect(stranded.calls).toEqual([]);
  });
  it("the open box says what happens, lists the people (you marked), asks for the name; the red button waits for it", async () => {
    const { ScheduleView } = await import("@/app/admin/[company]/[schedule]/schedule-view");
    const s = fullOverview().schedules[0];
    const html = renderToStaticMarkup(createElement(ScheduleView, { isServerAdmin: false, company: companies[0], schedule: s, canOpen: true, canCopy: true,
      canDelete: true, stranded: people.map((p) => ({ ...p, you: p.loginId === "l1" })), initialOpen: "delete-schedule" }));
    expectTidy(html);
    const text = html.replace(/&#x27;/g, "'");
    expect(html).toContain("data-delete-schedule-form");
    expect(text).toContain("disappears from everyone's list");
    expect(text).toContain("Deleted list on the Admin page");
    expect(text).toContain("Nothing is erased");
    expect(html).toMatch(/Alex Admin[\s\S]*user-1@example\.com[\s\S]*\(you\)/);
    expect(html).toContain("Casey Doctor");
    expect(html.match(/\(you\)/g)?.length).toBe(1);
    expect(html).toMatch(/<input[^>]*name="confirmName"/);
    const b = finalButton(html, "Delete schedule");
    expect(b).toBeDefined();
    expect(b).toMatch(/disabled=""/);
    expect(b).toContain("bg-red-600");
  });
  it("with nobody left without a schedule, it says so", async () => {
    const { ScheduleView } = await import("@/app/admin/[company]/[schedule]/schedule-view");
    const html = renderToStaticMarkup(createElement(ScheduleView, { isServerAdmin: true, company: companies[0], schedule: fullOverview().schedules[0], canOpen: true, canCopy: true,
      canDelete: true, stranded: [], initialOpen: "delete-schedule" }));
    expect(html).toContain("data-no-stranded");
  });
  it("sends DELETE with the typed name, goes to the company page on success, and keeps errors in its own box", () => {
    const v = src(SCHEDULE_VIEW);
    expect(v).toMatch(/req\.send\("\/api\/dir\/schedules", \{ scheduleId: s\.id, confirmName \}, "DELETE"/);
    expect(v).toMatch(/router\.push\(adminHref\(company\.slug\)\); router\.refresh\(\)/);
    expect(v).toMatch(/if \(guard\.isCurrent\(t\)\) setPanelError\(/);
  });
});

describe("card #719 2a: Delete company", () => {
  it("only a server administrator sees it; it lists the company's schedules and asks about the people of all of them", async () => {
    stranded.value = [people[1]];
    const html = await render("[company]/page", { company: "example-health" });
    expect(html).toContain("data-delete-company-open");
    expect(stranded.calls).toEqual([["s1"]]);
    session.value = { loginId: "l1", isServerAdmin: false }; stranded.calls = [];
    const other = await render("[company]/page", { company: "example-health" });
    expect(other).not.toContain("data-delete-company");
    expect(stranded.calls).toEqual([]);
  });
  it("the company of the first schedule has no Delete; a plain line says why", async () => {
    overview.value = { ...fullOverview(), firstScheduleId: "s1", firstCompanyId: "c1" };
    const html = (await render("[company]/page", { company: "example-health" })).replace(/&#x27;/g, "'");
    expect(html).not.toContain("data-delete-company");
    expect(html).toContain("holds the server's first schedule");
    expect(html).toContain("can't be deleted");
  });
  it("the open box lists the schedules deleted with it and the people, asks for the company's name", async () => {
    const { CompanyView } = await import("@/app/admin/[company]/company-view");
    const html = renderToStaticMarkup(createElement(CompanyView, { isServerAdmin: true, company: companies[0], admins: fullOverview().admins,
      schedules: [{ id: "s1", slug: "er", name: "Emergency Room", people: 2 }, { id: "s2", slug: "icu", name: "Intensive Care", people: 1 }],
      canDelete: true, stranded: people.map((p) => ({ ...p, you: p.loginId === "l1" })), initialOpen: "delete-company" }));
    expectTidy(html);
    expect(html).toContain("data-delete-company-form");
    expect(html).toMatch(/data-deleted-with[\s\S]*Emergency Room[\s\S]*Intensive Care/);
    expect(html).toMatch(/Alex Admin[\s\S]*\(you\)/);
    const b = finalButton(html, "Delete company");
    expect(b).toMatch(/disabled=""/);
    expect(b).toContain("bg-red-600");
  });
  it("sends DELETE with the typed name, goes to the Admin page on success, errors in its own box", () => {
    const v = src(COMPANY_VIEW);
    expect(v).toMatch(/req\.send\("\/api\/dir\/companies", \{ companyId: company\.id, confirmName \}, "DELETE"/);
    expect(v).toMatch(/router\.push\(ADMIN_PATH\); router\.refresh\(\)/);
    expect(v).toMatch(/if \(guard\.isCurrent\(t\)\) setPanelError\(/);
  });
});

describe("card #719 2a: the Deleted list", () => {
  it("a server administrator sees Deleted (n), each row with its company, when, and Restore", async () => {
    overview.value = { ...fullOverview(), deleted: deletedRows };
    const html = await render("page");
    expect(html).toContain("Deleted (2)");
    expect(html).toContain('data-restore="company:c5"');
    expect(html).toContain('data-restore="schedule:s7"');
    expect(html).toContain("Sat 2026-12-05 22:40 UTC");
    expect(html).toMatch(/Night Shift[\s\S]*Example Health/);
    // Codex r1 WARNING: a deleted company names the schedules its Restore brings back.
    expect(html).toContain("With its schedules: Days, Nights");
    expectTidy(html);
  });
  it("nothing deleted: no section; a company administrator never sees it", async () => {
    expect(await render("page")).not.toContain("data-deleted-list");
    overview.value = { ...fullOverview(), deleted: deletedRows };
    session.value = { loginId: "l2", isServerAdmin: false };
    expect(await render("page")).not.toContain("data-deleted-list");
  });
  it("Restore posts the row's own id to its own route; the answer stays with that row", () => {
    const v = src("companies-view.tsx");
    expect(v).toContain('"/api/dir/companies/restore"');
    expect(v).toContain('"/api/dir/schedules/restore"');
    expect(v).toMatch(/d\.kind === "company" \? \{ companyId: d\.id \} : \{ scheduleId: d\.id \}/);
    expect(v).toMatch(/if \(restoreGuard\.isCurrent\(t\)\) setRowError\(\{ key, error: r\.error \}\)/);
  });
});

describe("card #719 2a: one box at a time, and late answers stay with their box", () => {
  it.each([COMPANY_VIEW, SCHEDULE_VIEW])("%s: only show() opens a box, and it forgets the old box's request and error", (f) => {
    const v = src(f);
    expect(v.match(/setOpen\(/g)?.length).toBe(1);
    expect(v).toMatch(/const show = \(o: Open\) => \{[^}]*guard\.invalidate\(o\);[^}]*setPanelError\(null\);[^}]*setOpen\(o\); \};/);
  });
});

describe("card #733: Admin pages by web address", () => {
  it("a company's old address forwards to its current one; a schedule's too; both old at once forward to both current ones", async () => {
    retired.company["old-health"] = "c1";
    retired.schedule["c1/old-er"] = "s1";
    await expect(render("[company]/page", { company: "old-health" })).rejects.toMatchObject({ to: "/admin/example-health" });
    await expect(render("[company]/[schedule]/page", { company: "example-health", schedule: "old-er" })).rejects.toMatchObject({ to: "/admin/example-health/er" });
    await expect(render("[company]/[schedule]/page", { company: "old-health", schedule: "old-er" })).rejects.toMatchObject({ to: "/admin/example-health/er" });
  });
  it("an old address of a company this login doesn't manage is not found", async () => {
    retired.company["old-other"] = "c-other";
    await expect(render("[company]/page", { company: "old-other" })).rejects.toBeInstanceOf(NotFound);
    session.value = { loginId: "l2", isServerAdmin: false };
    overview.value = { ...fullOverview(), companies: [companies[0]] };
    retired.company["old-clinic"] = "c2";
    await expect(render("[company]/page", { company: "old-clinic" })).rejects.toBeInstanceOf(NotFound);
    await expect(render("[company]/page", { company: "sample-clinic" })).rejects.toBeInstanceOf(NotFound);
  });
  it("the old addresses by ids forward to the addresses by name", async () => {
    await expect(render("old")).rejects.toMatchObject({ to: "/admin" });
    await expect(render("old/[companyId]", { companyId: "c1" })).rejects.toMatchObject({ to: "/admin/example-health" });
    await expect(render("old/[companyId]/[scheduleId]", { companyId: "c1", scheduleId: "s1" })).rejects.toMatchObject({ to: "/admin/example-health/er" });
  });
  it("an old address by ids with a schedule of another company, or a company not managed, is not found", async () => {
    await expect(render("old/[companyId]/[scheduleId]", { companyId: "c1", scheduleId: "s3" })).rejects.toBeInstanceOf(NotFound);
    await expect(render("old/[companyId]", { companyId: "c-other" })).rejects.toBeInstanceOf(NotFound);
    session.value = { loginId: "l2", isServerAdmin: false };
    await expect(render("old/[companyId]", { companyId: "c1" })).rejects.toMatchObject({ to: "/admin/example-health" });
  });
  it("the old addresses still need a sign-in", async () => {
    session.value = { error: true };
    await expect(render("old/[companyId]", { companyId: "c1" })).rejects.toMatchObject({ to: "/login?relogin=1" });
  });
  it("after a rename the page goes to the new address (the answer's slug)", () => {
    expect(src(COMPANY_VIEW)).toMatch(/req\.post\("\/api\/dir\/companies", \{ companyId: company\.id,[^}]*\}, false, "PATCH"\)\s*\.then\(\(r\) => \{ if \(typeof r\?\.slug === "string"\) goToAdmin\(r\.slug\); \}\)/);
    expect(src(SCHEDULE_VIEW)).toMatch(/req\.post\("\/api\/dir\/schedules", \{ scheduleId: s\.id,[^}]*\}, false, "PATCH"\)\s*\.then\(\(r\) => \{ if \(typeof r\?\.slug === "string"\) goToAdmin\(company\.slug, r\.slug\); \}\)/);
  });
  it("the crumbs lead back by web address", async () => {
    const html = await render("[company]/[schedule]/page", { company: "example-health", schedule: "er" });
    expect(html).toMatch(/<a href="\/yosched\/admin"[^>]*>Admin<\/a>/);
    expect(html).toMatch(/<a href="\/yosched\/admin\/example-health"[^>]*>Example Health<\/a>/);
  });
});
