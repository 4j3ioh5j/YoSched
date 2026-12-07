import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DeletedItem, ErasedItem } from "@/lib/directory/manage-overview";

// Card #727: on the Companies page a server administrator opens the saved backup files of a deleted
// schedule (also each schedule of a deleted company) and of an erased schedule (a new Erased list), and
// downloads each one. The rebuild result also says how many erased addresses it kept reserved, and how
// many the file says were erased but are kept here.

vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`); },
  notFound: () => { throw new Error("not found"); },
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
// Card #613: the Servers section and this server's page read the server's own data.
vi.mock("@/lib/directory/server-overview", () => ({ thisServer: async () => ({ id: "a".repeat(24), name: "Main Server", admins: [{ id: "l1", name: "Alex Admin", email: "user-1@example.com" }] }) }));
// Card #613 slice 2: the Admin home also lists the other servers (none here).
vi.mock("@/lib/directory/other-servers", async (orig) => ({ ...(await orig<typeof import("@/lib/directory/other-servers")>()), listOtherServers: async () => [] }));
vi.mock("@/lib/directory/logins", () => ({ schedulesForLogin: async () => [] }));

const text = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
const unboxed = (html: string) => (html.match(/<(button|a)\b[^>]*>/g) ?? [])
  .filter((b) => b.startsWith("<button") || /\bdownload\b/.test(b))
  .filter((b) => !/class="[^"]*\brounded/.test(b) || !/class="[^"]*\b(bg-|border)/.test(b));

const deletedRows: DeletedItem[] = [
  { kind: "company", id: "c5", companyId: "c5", companyName: "Old Clinic", name: "Old Clinic", slug: "old-clinic", deletedAt: "2026-12-05T22:40:31.000Z", withCompany: false,
    schedules: ["Days"], backupSchedules: [{ id: "s51", name: "Days" }, { id: "s52", name: "Weekends" }] },
  { kind: "schedule", id: "s7", companyId: "c1", companyName: "Example Health", name: "Night Shift", slug: "nights", deletedAt: "2026-12-04T08:05:00.000Z", withCompany: false,
    schedules: [], backupSchedules: [] },
];
const erasedRows: ErasedItem[] = [
  { id: "s9", name: "Old Rota", companyName: "Example Health", erasedAt: "2026-12-05T10:00:00.000Z" },
];
const files = [
  { name: "pre-restore-20261201T020000Z.yosched-backup", bytes: 2_500_000, modifiedAt: "2026-12-01T02:00:00.000Z" },
  { name: "YoSched auto 2026-12-01 0100 UTC.yosched-backup", bytes: 1536, modifiedAt: "2026-12-01T01:00:00.000Z" },
];

beforeEach(() => {
  session.value = { loginId: "l1", isServerAdmin: true };
  overview.value = { companies: [], admins: [], schedules: [], rebuilding: [], deleted: [...deletedRows], erased: [...erasedRows], firstScheduleId: "s0", firstCompanyId: "c0" };
});

describe("card #727: Backups buttons on the Deleted and Erased lists", () => {
  it("a deleted schedule, each schedule of a deleted company, and each erased schedule get a Backups button", async () => {
    const mod = await import("@/app/admin/page");
    const html = renderToStaticMarkup(await mod.default());
    for (const id of ["s7", "s51", "s52"]) expect(html, id).toMatch(new RegExp(`<button\\b[^>]*data-backups-open="${id}"`));
    expect(html).toMatch(/data-deleted="schedule:s7"[\s\S]*data-backups-open="s7"/);
    expect(html).toMatch(/data-deleted="company:c5"[\s\S]*data-backups-open="s51"[\s\S]*data-backups-open="s52"/);
    expect(text(html)).toContain("Saved backups of Days");
    expect(unboxed(html)).toEqual([]);
    // Card #733: the Erased list is on Server maintenance (/admin/server).
    expect(html).not.toContain("data-erased-list");
    const server = renderToStaticMarkup(await (await import("@/app/admin/server/page")).default());
    expect(server).toMatch(new RegExp(`<button\\b[^>]*data-backups-open="s9"`));
    expect(server).toMatch(/data-erased-list=""[\s\S]*data-erased-row="s9"[\s\S]*data-backups-open="s9"/);
    expect(server).not.toContain("data-deleted-list");
    const t = text(server);
    expect(t).toContain("Erased (1)");
    expect(t).toContain("Old Rota");
    expect(t).toMatch(/Schedule in Example Health · erased \w{3} 2026-12-05 10:00/);
    expect(unboxed(server)).toEqual([]);
  });
  it("no erased schedules: no Erased list; a company administrator sees neither list", async () => {
    overview.value = { ...(overview.value as object), erased: [] };
    const server = await import("@/app/admin/server/page");
    expect(renderToStaticMarkup(await server.default())).not.toContain("data-erased-list");
    session.value = { loginId: "l2", isServerAdmin: false };
    overview.value = { ...(overview.value as object), companies: [{ id: "c1", slug: "a", name: "A" }, { id: "c2", slug: "b", name: "B" }], erased: [...erasedRows] };
    const html = renderToStaticMarkup(await (await import("@/app/admin/page")).default());
    expect(html).not.toContain("data-erased-list");
    expect(html).not.toContain("data-backups-open");
    await expect(server.default()).rejects.toThrow("not found"); // for a company administrator
  });
  it("opening one shows its panel only, reading the list", async () => {
    const { CompaniesView } = await import("@/app/admin/companies-view");
    const html = renderToStaticMarkup(createElement(CompaniesView, { view: "server", isServerAdmin: true, companies: [], rebuilding: [], deleted: [...deletedRows], erased: [...erasedRows], initialOpen: "backups:s9" }));
    expect(html.match(/data-backups-panel=/g)?.length).toBe(1);
    expect(html).toMatch(/data-erased-row="s9"[\s\S]*data-backups-panel="s9"/);
    expect(text(html)).toContain("Reading the saved backups…");
  });
});

describe("card #727: the backups panel", () => {
  async function list(load: unknown) {
    const { SavedBackupsList } = await import("@/app/admin/saved-backups");
    return renderToStaticMarkup(createElement(SavedBackupsList, { scheduleId: "s 9", name: "Old Rota", load, zone: "UTC", onClose() {} } as never));
  }
  it("lists each file (time and size) with a Download button to its own address", async () => {
    const html = await list({ ok: true, files });
    const t = text(html);
    expect(t).toContain("Saved backups of Old Rota");
    expect(t).toContain("Tue 2026-12-01 02:00 UTC");
    expect(t).toContain("2.4 MB");
    expect(t).toContain("1.5 KB");
    expect(t).toContain("pre-restore-20261201T020000Z.yosched-backup");
    const links = html.match(/<a\b[^>]*>Download<\/a>/g) ?? [];
    expect(links).toHaveLength(2);
    expect(links[1]).toContain(`href="/yosched/api/dir/schedules/backups/file?scheduleId=s%209&amp;name=YoSched%20auto%202026-12-01%200100%20UTC.yosched-backup"`);
    expect(links[1]).toMatch(/\bdownload=""/);
    expect(unboxed(html)).toEqual([]);
    expect(html).toMatch(/<button\b[^>]*>Close<\/button>/);
  });
  it("none: 'No saved backups'; an error is shown as given", async () => {
    expect(text(await list({ ok: true, files: [] }))).toContain("No saved backups for this schedule on this server.");
    expect(text(await list({ ok: false, error: "That schedule isn't on this server." }))).toContain("That schedule isn't on this server.");
    expect(text(await list(null))).toContain("Reading the saved backups…");
  });
  it("reads its own address and accepts only a well-formed answer", async () => {
    const { fetchSavedBackups } = await import("@/app/admin/saved-backups");
    const calls: string[] = [];
    const ok = (body: unknown, status = 200) => async (u: string) => { calls.push(u); return new Response(JSON.stringify(body), { status }); };
    expect(await fetchSavedBackups("s 9", ok({ files }))).toEqual({ ok: true, files });
    expect(calls[0]).toBe("/yosched/api/dir/schedules/backups?scheduleId=s%209");
    expect(await fetchSavedBackups("s9", ok({ files: [{ name: 3 }] }))).toMatchObject({ ok: false });
    expect(await fetchSavedBackups("s9", ok({}))).toMatchObject({ ok: false });
    expect(await fetchSavedBackups("s9", ok({ error: "Only a deleted or erased schedule's saved backups are listed here." }, 409)))
      .toEqual({ ok: false, error: "Only a deleted or erased schedule's saved backups are listed here." });
    expect(await fetchSavedBackups("s9", async () => { throw new Error("offline"); })).toEqual({ ok: false, error: "The server couldn't be reached. Try again." });
  });
});

describe("card #727: the erase panel and the rebuild result", () => {
  it("the erase panel says the backups stay and where to download them", async () => {
    const { EraseForm } = await import("@/app/admin/erase-panel");
    const preview = { kind: "schedule", id: "s7", name: "Night Shift", address: "example-health/nights", people: [], schedules: [], companyAdmins: [] };
    const t = text(renderToStaticMarkup(createElement(EraseForm, { preview, typed: "", onTyped() {}, busy: false, error: null, onErase() {}, onCancel() {} } as never)));
    expect(t).toContain("Backups made before now stay on the server: you can still download them from the Erased list on this page.");
    expect(t).not.toContain("won't list them anymore");
  });
  it("the rebuild result shows both counts when above 0, and neither at 0", async () => {
    const { RebuildResult } = await import("@/app/admin/companies-view");
    const base = { companies: 1, schedules: 2, skipped: [], skippedAddresses: 0, done: ["a", "b"], unfinished: [] };
    const some = text(renderToStaticMarkup(createElement(RebuildResult, { rebuilt: { ...base, reserved: 3, erasedInFileKeptHere: 1 } })));
    expect(some).toContain("Addresses kept reserved for 3 erased companies or schedules.");
    expect(some).toContain("Erased in the file but still here, left as they are: 1.");
    const none = text(renderToStaticMarkup(createElement(RebuildResult, { rebuilt: { ...base, reserved: 0, erasedInFileKeptHere: 0 } })));
    expect(none).not.toContain("kept reserved for");
    expect(none).not.toContain("Erased in the file");
    // An older server's answer has neither field.
    expect(text(renderToStaticMarkup(createElement(RebuildResult, { rebuilt: base as never })))).not.toContain("Erased");
  });
});
