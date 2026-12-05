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
    overview.value = { companies: [], admins: [], schedules: [], rebuilding: [] };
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
    expect(src).toMatch(new RegExp(`const show = \\(o: Open\\) => \\{ ${clear.replace(/[()]/g, "\\$&")}; setOpen\\(o\\); \\};`));
    expect(src.match(/setOpen\(/g)?.length).toBe(1); // only show() sets the open panel
  });
});
