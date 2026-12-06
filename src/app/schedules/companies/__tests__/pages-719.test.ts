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
  usePathname: () => "/schedules/companies",
}));
vi.mock("@/app/nav-header", () => ({ NavHeader: () => null }));

const session = vi.hoisted(() => ({ value: { loginId: "l1", isServerAdmin: true } as Record<string, unknown> }));
const overview = vi.hoisted(() => ({ value: null as unknown }));
const mine = vi.hoisted(() => ({ value: [] as unknown[] }));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async () => session.value }));
vi.mock("@/lib/directory/manage-overview", () => ({ manageOverview: async () => overview.value }));
vi.mock("@/lib/directory/logins", () => ({ schedulesForLogin: async () => mine.value }));
const stranded = vi.hoisted(() => ({ value: [] as unknown[], calls: [] as string[][] }));
vi.mock("@/lib/directory/delete", () => ({ strandedLogins: async (ids: string[]) => { stranded.calls.push(ids); return stranded.value; } }));

const ROOT = path.resolve(__dirname, "../../../../..");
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
  "page": () => import("@/app/schedules/companies/page"),
  "[companyId]/page": () => import("@/app/schedules/companies/[companyId]/page"),
  "[companyId]/[scheduleId]/page": () => import("@/app/schedules/companies/[companyId]/[scheduleId]/page"),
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
    const before = html.slice(0, m.index);
    if (before.lastIndexOf("<label") <= before.lastIndexOf("</label>")) bad.push(m[0]);
  }
  return bad;
}
/** Every <button> is a box (a background or a border, and rounded corners). */
const unboxed = (html: string) => (html.match(/<button\b[^>]*>/g) ?? []).filter((b) => !/class="[^"]*\brounded/.test(b) || !/class="[^"]*\b(bg-|border)/.test(b));
/** A file input is never the browser's bare "Choose File / No file chosen". */
const bareFile = (html: string) => (html.match(/<input\b[^>]*type="file"[^>]*>/g) ?? []).filter((i) => !/\bsr-only\b/.test(i) || !/aria-label="[^"]+"/.test(i));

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
  it("lists every managed company with a link to its page, and the server tools for a server administrator", async () => {
    const html = await render("page");
    expect(html).toContain('href="/yosched/schedules/companies/c1"');
    expect(html).toContain('href="/yosched/schedules/companies/c2"');
    for (const d of ["data-new-company-open", "data-rebuild-open", "data-import-company-open", "data-rebuilding=\"s9\""]) expect(html, d).toContain(d);
    expectTidy(html);
  });
  it("a company administrator sees no server tools; with one company they go straight to it", async () => {
    session.value = { loginId: "l2", isServerAdmin: false };
    const html = await render("page");
    for (const d of ["data-new-company", "data-rebuild", "data-import-company", "data-rebuilding"]) expect(html, d).not.toContain(d);
    overview.value = { ...fullOverview(), companies: [companies[0]], rebuilding: [] };
    await expect(render("page")).rejects.toMatchObject({ to: "/schedules/companies/c1" });
  });
  it("a server administrator with no company yet still reaches the page (New company, server tools); anyone else goes on", async () => {
    overview.value = { companies: [], admins: [], schedules: [], rebuilding: [], deleted: [], firstScheduleId: null, firstCompanyId: null };
    const html = await render("page");
    expect(html).toContain("data-new-company-open");
    expect(html).toContain("data-rebuild-open");
    expect(html).toContain("No companies yet.");
    session.value = { loginId: "l2", isServerAdmin: false };
    await expect(render("page")).rejects.toMatchObject({ to: "/go" });
  });
  it("the old manage address leads to the companies page", async () => {
    const mod = await import("@/app/schedules/manage/page");
    await expect(mod.default()).rejects.toMatchObject({ to: "/schedules/companies" });
  });
});

describe("card #719: a company's page", () => {
  it("shows only that company's schedules, each linking to its own page", async () => {
    const html = await render("[companyId]/page", { companyId: "c1" });
    expect(html).toContain('href="/yosched/schedules/companies/c1/s1"');
    expect(html).not.toContain("Front Desk");
    expect(html).toContain("data-new-schedule-open");
    expect(html).toContain("data-import-schedule-open");
    expect(html).toContain("data-export-company-open");
    expectTidy(html);
  });
  it("its open forms are tidy too (labels, buttons, file chooser)", async () => {
    const { CompanyView } = await import("@/app/schedules/companies/[companyId]/company-view");
    const o = fullOverview();
    for (const open of ["new-schedule", "import-schedule", "rename-company", "export-company"]) {
      const html = renderToStaticMarkup(createElement(CompanyView, { isServerAdmin: true, company: companies[0], admins: o.admins,
        schedules: [{ id: "s1", slug: "er", name: "Emergency Room", people: 2 }], initialOpen: open }));
      expectTidy(html);
      expect(html, open).toContain(`data-${open}-form`);
    }
  });
  it("administrators are added and removed, and the company renamed, only by a server administrator", async () => {
    let html = await render("[companyId]/page", { companyId: "c1" });
    for (const d of ["data-add-admin", "data-remove-admin", "data-rename-company-open"]) expect(html, d).toContain(d);
    session.value = { loginId: "l2", isServerAdmin: false };
    html = await render("[companyId]/page", { companyId: "c1" });
    for (const d of ["data-add-admin", "data-remove-admin", "data-rename-company-open"]) expect(html, d).not.toContain(d);
  });
  it("a company this login does not manage is not found", async () => {
    await expect(render("[companyId]/page", { companyId: "c-other" })).rejects.toBeInstanceOf(NotFound);
  });
});

describe("card #719: a schedule's page", () => {
  it("shows who has access, with Remove access buttons, and the schedule's actions", async () => {
    const html = await render("[companyId]/[scheduleId]/page", { companyId: "c1", scheduleId: "s1" });
    expect(html).toContain("Casey Doctor");
    expect(html).toContain("data-revoke");
    for (const d of ["data-grant-open", "data-rename-schedule-open", "data-copy-schedule-open", "data-export-schedule-open"]) expect(html, d).toContain(d);
    expect(html).toContain('href="/yosched/example-health/er/"');
    expectTidy(html);
  });
  it("its open forms are tidy too", async () => {
    const { ScheduleView } = await import("@/app/schedules/companies/[companyId]/[scheduleId]/schedule-view");
    const s = fullOverview().schedules[0];
    for (const open of ["grant", "rename-schedule", "copy-schedule", "export-schedule"]) {
      const html = renderToStaticMarkup(createElement(ScheduleView, { isServerAdmin: true, company: companies[0], schedule: s, canOpen: true, canCopy: true, initialOpen: open }));
      expectTidy(html);
      expect(html, open).toContain(`data-${open}-form`);
    }
  });
  it("Make a copy only for a schedule this login can back up; Open only for one it can open", async () => {
    mine.value = [mineRow("s1", "c1", "example-health", "er", false)];
    let html = await render("[companyId]/[scheduleId]/page", { companyId: "c1", scheduleId: "s1" });
    expect(html).not.toContain("data-copy-schedule");
    mine.value = [];
    html = await render("[companyId]/[scheduleId]/page", { companyId: "c1", scheduleId: "s1" });
    expect(html).not.toContain("data-open-schedule");
  });
  it("a new login's name is asked only of a server administrator", async () => {
    const { ScheduleView } = await import("@/app/schedules/companies/[companyId]/[scheduleId]/schedule-view");
    const s = fullOverview().schedules[0];
    const as = (isServerAdmin: boolean) => renderToStaticMarkup(createElement(ScheduleView, { isServerAdmin, company: companies[0], schedule: s, canOpen: true, canCopy: true, initialOpen: "grant" }));
    expect(as(true)).toContain('name="name"');
    expect(as(false)).not.toContain('name="name"');
  });
  it("a schedule of another company, or one not managed, is not found", async () => {
    await expect(render("[companyId]/[scheduleId]/page", { companyId: "c1", scheduleId: "s3" })).rejects.toBeInstanceOf(NotFound);
    await expect(render("[companyId]/[scheduleId]/page", { companyId: "c1", scheduleId: "s-none" })).rejects.toBeInstanceOf(NotFound);
  });
});

describe("card #719: the companies-page tools", () => {
  it("the import and rebuild forms are tidy when open", async () => {
    const { CompaniesView } = await import("@/app/schedules/companies/companies-view");
    const o = fullOverview();
    for (const open of ["new-company", "import-company", "rebuild"]) {
      const html = renderToStaticMarkup(createElement(CompaniesView, { isServerAdmin: true, companies: o.companies.map((c) => ({ ...c, schedules: 1, admins: 1 })), rebuilding: o.rebuilding, initialOpen: open }));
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
    expect(list).toContain("/schedules/companies");
    expect(readFileSync(path.join(ROOT, "src/app/go/page.tsx"), "utf8")).toContain('redirect("/schedules/companies")');
  });
});

describe("card #719: a reopened import box starts fresh", () => {
  // Review follow-up: Check file → Cancel → reopen showed the old package's check result beside an
  // empty file chooser. Every open, switch and close goes through show(), which drops the result.
  it.each([
    ["src/app/schedules/companies/[companyId]/company-view.tsx", "setChecked(null)"],
    ["src/app/schedules/companies/companies-view.tsx", "setCompanyChecked(null)"],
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
const src = (f: string) => readFileSync(path.join(ROOT, "src/app/schedules/companies", f), "utf8");
const SCHEDULE_VIEW = "[companyId]/[scheduleId]/schedule-view.tsx";
const COMPANY_VIEW = "[companyId]/company-view.tsx";
const FIRST_SCHEDULE = "This is the server's first schedule. It holds the server's sign-in and backup settings, so it can't be deleted.";
/** The final "yes" button of the open delete box. */
const finalButton = (html: string, label: string) => (html.match(/<button\b[^>]*type="submit"[^>]*>[^<]*<\/button>/g) ?? []).find((b) => b.includes(label));

describe("card #719 2a: the typed name and the time", () => {
  it("the delete button is enabled only by the name typed exactly", async () => {
    const { nameMatches } = await import("@/app/schedules/companies/deleting");
    expect(nameMatches("Emergency Room", "Emergency Room")).toBe(true);
    expect(nameMatches("emergency room", "Emergency Room")).toBe(false);
    expect(nameMatches("Emergency Room ", "Emergency Room")).toBe(false);
    expect(nameMatches(" Emergency Room", "Emergency Room")).toBe(false);
    expect(nameMatches("Emergency", "Emergency Room")).toBe(false);
    expect(nameMatches("", "")).toBe(false);
  });
  it("when it was deleted: weekday, date and 24-hour time, with the zone", async () => {
    const { formatWhen } = await import("@/app/schedules/companies/deleting");
    expect(formatWhen("2026-12-05T22:40:31.000Z", "UTC")).toBe("Sat 2026-12-05 22:40 UTC");
    expect(formatWhen("2026-12-06T00:05:00.000Z", "UTC")).toBe("Sun 2026-12-06 00:05 UTC");
    expect(formatWhen("2026-12-06T00:05:00.000Z", "America/New_York")).toBe("Sat 2026-12-05 19:05 EST");
    expect(formatWhen("not a date", "UTC")).toBe("");
  });
});

describe("card #719 2a: Delete schedule", () => {
  it("every administrator of the company sees it; the people left with no schedule come from this schedule", async () => {
    session.value = { loginId: "l1", isServerAdmin: false };
    const html = await render("[companyId]/[scheduleId]/page", { companyId: "c1", scheduleId: "s1" });
    expect(html).toContain("data-delete-schedule-open");
    expect(html).not.toContain(FIRST_SCHEDULE);
    expect(stranded.calls).toEqual([["s1"]]);
  });
  it("the first schedule has no Delete; a plain line says why", async () => {
    overview.value = { ...fullOverview(), firstScheduleId: "s1", firstCompanyId: "c1" };
    const html = await render("[companyId]/[scheduleId]/page", { companyId: "c1", scheduleId: "s1" });
    expect(html).not.toContain("data-delete-schedule");
    expect(html.replace(/&#x27;/g, "'")).toContain(FIRST_SCHEDULE);
    expect(stranded.calls).toEqual([]);
  });
  it("the open box says what happens, lists the people (you marked), asks for the name; the red button waits for it", async () => {
    const { ScheduleView } = await import("@/app/schedules/companies/[companyId]/[scheduleId]/schedule-view");
    const s = fullOverview().schedules[0];
    const html = renderToStaticMarkup(createElement(ScheduleView, { isServerAdmin: false, company: companies[0], schedule: s, canOpen: true, canCopy: true,
      canDelete: true, stranded: people.map((p) => ({ ...p, you: p.loginId === "l1" })), initialOpen: "delete-schedule" }));
    expectTidy(html);
    const text = html.replace(/&#x27;/g, "'");
    expect(html).toContain("data-delete-schedule-form");
    expect(text).toContain("disappears from everyone's list");
    expect(text).toContain("Deleted list on the Companies page");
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
    const { ScheduleView } = await import("@/app/schedules/companies/[companyId]/[scheduleId]/schedule-view");
    const html = renderToStaticMarkup(createElement(ScheduleView, { isServerAdmin: true, company: companies[0], schedule: fullOverview().schedules[0], canOpen: true, canCopy: true,
      canDelete: true, stranded: [], initialOpen: "delete-schedule" }));
    expect(html).toContain("data-no-stranded");
  });
  it("sends DELETE with the typed name, goes to the company page on success, and keeps errors in its own box", () => {
    const v = src(SCHEDULE_VIEW);
    expect(v).toMatch(/req\.send\("\/api\/dir\/schedules", \{ scheduleId: s\.id, confirmName \}, "DELETE"/);
    expect(v).toMatch(/router\.push\(`\$\{COMPANIES_PATH\}\/\$\{company\.id\}`\); router\.refresh\(\)/);
    expect(v).toMatch(/if \(guard\.isCurrent\(t\)\) setPanelError\(/);
  });
});

describe("card #719 2a: Delete company", () => {
  it("only a server administrator sees it; it lists the company's schedules and asks about the people of all of them", async () => {
    stranded.value = [people[1]];
    const html = await render("[companyId]/page", { companyId: "c1" });
    expect(html).toContain("data-delete-company-open");
    expect(stranded.calls).toEqual([["s1"]]);
    session.value = { loginId: "l1", isServerAdmin: false }; stranded.calls = [];
    const other = await render("[companyId]/page", { companyId: "c1" });
    expect(other).not.toContain("data-delete-company");
    expect(stranded.calls).toEqual([]);
  });
  it("the company of the first schedule has no Delete; a plain line says why", async () => {
    overview.value = { ...fullOverview(), firstScheduleId: "s1", firstCompanyId: "c1" };
    const html = (await render("[companyId]/page", { companyId: "c1" })).replace(/&#x27;/g, "'");
    expect(html).not.toContain("data-delete-company");
    expect(html).toContain("holds the server's first schedule");
    expect(html).toContain("can't be deleted");
  });
  it("the open box lists the schedules deleted with it and the people, asks for the company's name", async () => {
    const { CompanyView } = await import("@/app/schedules/companies/[companyId]/company-view");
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
  it("sends DELETE with the typed name, goes to the Companies page on success, errors in its own box", () => {
    const v = src(COMPANY_VIEW);
    expect(v).toMatch(/req\.send\("\/api\/dir\/companies", \{ companyId: company\.id, confirmName \}, "DELETE"/);
    expect(v).toMatch(/router\.push\(COMPANIES_PATH\); router\.refresh\(\)/);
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
