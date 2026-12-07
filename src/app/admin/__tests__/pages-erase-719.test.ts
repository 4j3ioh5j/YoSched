import { beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createRequestGuard } from "@/lib/request-guard";
import type { DeletedItem } from "@/lib/directory/manage-overview";

// Card #719 slice 2b: "Erase for good" on the Deleted list. Each row gets the button beside Restore;
// it opens one panel (loaded from the erase preview) that says what is erased, what stays reserved,
// who is left with nothing, and waits for the name typed exactly.

class Redirect extends Error { constructor(public to: string) { super(`redirect ${to}`); } }
vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Redirect(to); },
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

const ROOT = path.resolve(__dirname, "../../../..");
const src = (f: string) => readFileSync(path.join(ROOT, "src/app/admin", f), "utf8");
const text = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

const deletedRows: DeletedItem[] = [
  { kind: "company", id: "c5", companyId: "c5", companyName: "Old Clinic", name: "Old Clinic", slug: "old-clinic", deletedAt: "2026-12-05T22:40:31.000Z", withCompany: false, schedules: ["Days", "Nights"], backupSchedules: [] },
  { kind: "schedule", id: "s7", companyId: "c1", companyName: "Example Health", name: "Night Shift", slug: "nights", deletedAt: "2026-12-04T08:05:00.000Z", withCompany: false, schedules: [], backupSchedules: [] },
];
function overviewWith(deleted: unknown[]) {
  return { companies: [{ id: "c1", slug: "example-health", name: "Example Health" }], admins: [], schedules: [], rebuilding: [], deleted, firstScheduleId: "s0", firstCompanyId: "c0" };
}
const schedulePreview = {
  kind: "schedule", id: "s7", name: "Night Shift", address: "example-health/nights",
  people: [{ name: "Casey Doctor", email: "user-3@example.com" }, { name: "Jamie Nurse", email: "user-4@example.com" }],
  schedules: [], companyAdmins: [],
};
const companyPreview = {
  kind: "company", id: "c5", name: "Old Clinic", address: "old-clinic",
  people: [{ name: "Casey Doctor", email: "user-3@example.com" }],
  schedules: [{ name: "Days", alone: false }, { name: "Nights", alone: false }, { name: "Weekends", alone: true }],
  companyAdmins: [{ name: "Alex Admin", email: "user-1@example.com" }],
};

/** Same tidiness rules as pages-719: every field labeled, every button a box. */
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
const unboxed = (html: string) => (html.match(/<button\b[^>]*>/g) ?? []).filter((b) => !/class="[^"]*\brounded/.test(b) || !/class="[^"]*\b(bg-|border)/.test(b));
const buttons = (html: string) => html.match(/<button\b[^>]*>[^<]*<\/button>/g) ?? [];
const button = (html: string, label: string) => buttons(html).find((b) => b.endsWith(`>${label}</button>`));

beforeEach(() => {
  session.value = { loginId: "l1", isServerAdmin: true };
  overview.value = overviewWith([...deletedRows]);
});

describe("card #719 2b: the Deleted list offers Erase for good", () => {
  it("each row has Erase for good (red outline) beside Restore, and the help says nothing is erased until then", async () => {
    const mod = await import("@/app/admin/page");
    const html = renderToStaticMarkup(await mod.default());
    for (const key of ["company:c5", "schedule:s7"]) {
      expect(html).toContain(`data-restore="${key}"`);
      const b = (html.match(new RegExp(`<button\\b[^>]*data-erase-open="${key}"[^>]*>[^<]*</button>`)) ?? [])[0];
      expect(b, key).toBeDefined();
      expect(b).toContain(">Erase for good</button>");
      expect(b).toContain("border-red-700");
      expect(b).not.toContain("bg-red-600");
    }
    expect(text(html)).toContain("Nothing in them is erased until you choose Erase for good. Restore brings one back as it was");
    expect(text(html)).not.toContain("Nothing in them was erased.");
    expect(unlabeled(html)).toEqual([]);
    expect(unboxed(html)).toEqual([]);
  });
  it("one panel at a time: opening a row's Erase shows its panel only, loading what will be erased", async () => {
    const { CompaniesView } = await import("@/app/admin/companies-view");
    const html = renderToStaticMarkup(createElement(CompaniesView, { isServerAdmin: true, companies: [], rebuilding: [], deleted: [...deletedRows], initialOpen: "erase:schedule:s7" }));
    expect(html.match(/data-erase-panel=/g)?.length).toBe(1);
    expect(html).toMatch(/data-deleted="schedule:s7"[\s\S]*data-erase-panel="schedule:s7"/);
    expect(html).not.toContain('data-erase-panel="company:c5"');
    expect(text(html)).toContain("Erase Night Shift for good?");
    expect(html).toContain("data-erase-loading");
    expect(button(html, "Cancel")).toBeDefined();
    // No final button before the preview is read.
    expect(buttons(html).filter((b) => b.includes('type="submit"') && b.endsWith(">Erase for good</button>"))).toEqual([]);
  });
});

describe("card #719 2b: the erase panel says what happens", () => {
  async function form(preview: unknown, typed: string, extra: Record<string, unknown> = {}) {
    const { EraseForm } = await import("@/app/admin/erase-panel");
    return renderToStaticMarkup(createElement(EraseForm, { preview, typed, onTyped() {}, busy: false, error: null, onErase() {}, onCancel() {}, ...extra } as never));
  }
  /** The whole panel with the preview read (its title is the panel's). */
  async function panel(preview: { kind: string; id: string; name: string }) {
    const { ErasePanel } = await import("@/app/admin/erase-panel");
    return text(renderToStaticMarkup(createElement(ErasePanel, { target: { kind: preview.kind, id: preview.id }, name: "Row name", load: { ok: true, preview },
      busy: false, error: null, onErase() {}, onCancel() {} } as never)));
  }
  it("a schedule: everything erased, the address reserved, backups kept, the people left with nothing", async () => {
    const html = await form(schedulePreview, "");
    const t = text(html);
    expect(await panel(schedulePreview)).toContain("Erase Night Shift for good?");
    expect(t).toContain("Everything in it is erased: staff, shifts, requests, settings and history. This can't be undone, and it can't be restored afterward.");
    expect(t).toContain("Its address /example-health/nights and its old addresses stay reserved: they never lead to another schedule, and no new schedule can use them.");
    expect(t).toContain("Backups made before now stay on the server: you can still download them from the Erased list on this page. A backup file can be restored into a new schedule."); // card #727
    expect(t).toContain("These people could open only this schedule. They keep their sign-in, but it will open nothing:");
    expect(html).toMatch(/Casey Doctor[\s\S]*user-3@example\.com[\s\S]*Jamie Nurse[\s\S]*user-4@example\.com/);
    expect(t).not.toContain("Its schedules are erased with it");
    expect(t).not.toContain("company administrators");
    expect(t).toContain("Type the schedule's name to erase it");
    expect(html).toMatch(/<input[^>]*name="confirmName"/);
    expect(unlabeled(html)).toEqual([]);
    expect(unboxed(html)).toEqual([]);
  });
  it("nobody left with nothing: the people line is left out", async () => {
    const t = text(await form({ ...schedulePreview, people: [] }, ""));
    expect(t).not.toContain("These people could open only");
  });
  it("an address given with a leading slash is shown once", async () => {
    expect(text(await form({ ...schedulePreview, address: "/example-health/nights" }, ""))).toContain("Its address /example-health/nights and");
  });
  it("a company: its schedules (the ones deleted earlier on their own marked), its administrators, the company's name", async () => {
    const html = await form(companyPreview, "");
    const t = text(html);
    expect(await panel(companyPreview)).toContain("Erase Old Clinic for good?");
    expect(t).toContain("Its schedules are erased with it: Days, Nights, Weekends (deleted earlier on its own)");
    expect(t).toContain("Its company administrators lose that role:");
    expect(html).toMatch(/Alex Admin[\s\S]*user-1@example\.com/);
    expect(t).toContain("Its address /old-clinic and its old addresses stay reserved: they never lead to another company, and no new company can use them.");
    expect(t).toContain("These people could open only this company's schedules. They keep their sign-in, but it will open nothing:");
    expect(t).toContain("Type the company's name to erase it");
    const none = text(await form({ ...companyPreview, companyAdmins: [], schedules: [] }, ""));
    expect(none).not.toContain("lose that role");
    expect(none).not.toContain("Its schedules are erased with it");
  });
  it("Erase for good (solid red) is enabled only by the name typed exactly; Cancel is always there", async () => {
    for (const typed of ["", "night shift", "Night Shift ", "Night"]) {
      const b = button(await form(schedulePreview, typed), "Erase for good");
      expect(b, typed).toBeDefined();
      expect(b, typed).toMatch(/disabled=""/);
    }
    const html = await form(schedulePreview, "Night Shift");
    const b = button(html, "Erase for good");
    expect(b).toContain('type="submit"');
    expect(b).toContain("bg-red-600");
    expect(b).not.toMatch(/disabled=""/);
    expect(button(html, "Cancel")).toBeDefined();
  });
  it("while the erase runs the buttons wait; its own error shows in the panel", async () => {
    const html = await form(schedulePreview, "Night Shift", { busy: true, error: "This schedule was already erased." });
    expect(buttons(html).every((b) => /disabled=""/.test(b))).toBe(true);
    expect(html).toMatch(/role="alert"[^>]*>This schedule was already erased\./);
  });
  it("the panel: loading, then the preview's error with Cancel, then the form", async () => {
    const { ErasePanel } = await import("@/app/admin/erase-panel");
    const props = { target: { kind: "schedule", id: "s7" }, name: "Night Shift", busy: false, error: null, onErase() {}, onCancel() {} };
    const loading = renderToStaticMarkup(createElement(ErasePanel, { ...props, load: null } as never));
    expect(loading).toContain("data-erase-loading");
    const failed = renderToStaticMarkup(createElement(ErasePanel, { ...props, load: { ok: false, error: "Only a deleted schedule can be erased. Delete it first." } } as never));
    expect(failed).toMatch(/role="alert"[^>]*>Only a deleted schedule can be erased\. Delete it first\./);
    expect(button(failed, "Cancel")).toBeDefined();
    expect(failed).not.toContain('name="confirmName"');
    const ready = renderToStaticMarkup(createElement(ErasePanel, { ...props, load: { ok: true, preview: schedulePreview } } as never));
    expect(ready).toContain('name="confirmName"');
    expect(ready).toContain('data-erase-panel="schedule:s7"');
  });
  it("after an erase the page says '<name> was erased.'", async () => {
    const { ErasedLine } = await import("@/app/admin/erase-panel");
    expect(renderToStaticMarkup(createElement(ErasedLine, { name: "Night Shift" }))).toMatch(/role="status"[^>]*>Night Shift was erased\.</);
    expect(renderToStaticMarkup(createElement(ErasedLine, { name: null }))).toBe("");
  });
});

describe("card #719 2b: the requests", () => {
  it("the preview is read from its own address (base path, encoded id) and must be for the row asked", async () => {
    const { fetchErasePreview } = await import("@/app/admin/deleting");
    const calls: [string, RequestInit | undefined][] = [];
    const ok = (body: unknown, status = 200) => async (u: string, i?: RequestInit) => { calls.push([u, i]); return new Response(JSON.stringify(body), { status }); };
    expect(await fetchErasePreview({ kind: "schedule", id: "s 7" }, ok({ ...schedulePreview, id: "s 7" }))).toEqual({ ok: true, preview: { ...schedulePreview, id: "s 7" } });
    expect(calls[0][0]).toBe("/yosched/api/dir/erase-preview?kind=schedule&id=s%207");
    expect(calls[0][1]?.method ?? "GET").toBe("GET");
    await fetchErasePreview({ kind: "company", id: "c5" }, ok(companyPreview));
    expect(calls[1][0]).toBe("/yosched/api/dir/erase-preview?kind=company&id=c5");
    // An answer about another row (or kind) is never shown.
    expect(await fetchErasePreview({ kind: "schedule", id: "s8" }, ok(schedulePreview))).toEqual({ ok: false, error: "That didn't work. Try again." });
    expect(await fetchErasePreview({ kind: "company", id: "s7" }, ok(schedulePreview))).toMatchObject({ ok: false });
    expect(await fetchErasePreview({ kind: "schedule", id: "s7" }, ok({ ...schedulePreview, people: null }))).toMatchObject({ ok: false });
    // The server's sentence is shown as given.
    expect(await fetchErasePreview({ kind: "schedule", id: "s7" }, ok({ error: "Only a deleted schedule can be erased. Delete it first." }, 409)))
      .toEqual({ ok: false, error: "Only a deleted schedule can be erased. Delete it first." });
    expect(await fetchErasePreview({ kind: "schedule", id: "s7" }, async () => { throw new Error("offline"); }))
      .toEqual({ ok: false, error: "The server couldn't be reached. Try again." });
  });
  it("a late preview for another row is ignored; the open row's answer is shown", async () => {
    const { loadPreviewFor } = await import("@/app/admin/deleting");
    const guard = createRequestGuard();
    const pending: Record<string, (r: Response) => void> = {};
    const fetchFn = (u: string) => new Promise<Response>((res) => { pending[u.includes("company") ? "c5" : "s7"] = res; });
    const shown: string[] = [];
    guard.invalidate("erase:company:c5");
    const a = loadPreviewFor({ kind: "company", id: "c5" }, guard, fetchFn, (r) => shown.push(r.ok ? r.preview.id : r.error));
    guard.invalidate("erase:schedule:s7"); // the person opened another row's Erase
    const b = loadPreviewFor({ kind: "schedule", id: "s7" }, guard, fetchFn, (r) => shown.push(r.ok ? r.preview.id : r.error));
    pending.s7(new Response(JSON.stringify(schedulePreview)));
    pending.c5(new Response(JSON.stringify(companyPreview)));
    await Promise.all([a, b]);
    expect(shown).toEqual(["s7"]);
    // Closed before the answer came: nothing is shown.
    guard.invalidate("erase:company:c5");
    const c = loadPreviewFor({ kind: "company", id: "c5" }, guard, fetchFn, (r) => shown.push(r.ok ? r.preview.id : r.error));
    guard.invalidate(null);
    pending.c5(new Response(JSON.stringify(companyPreview)));
    await c;
    expect(shown).toEqual(["s7"]);
  });
  it("Erase for good posts the row's own id and the typed name to its own route", async () => {
    const { eraseRoute, eraseBody, eraseKey } = await import("@/app/admin/deleting");
    expect(eraseRoute({ kind: "schedule", id: "s7" })).toBe("/api/dir/schedules/erase");
    expect(eraseRoute({ kind: "company", id: "c5" })).toBe("/api/dir/companies/erase");
    expect(eraseBody({ kind: "schedule", id: "s7" }, "Night Shift")).toEqual({ scheduleId: "s7", confirmName: "Night Shift" });
    expect(eraseBody({ kind: "company", id: "c5" }, "Old Clinic")).toEqual({ companyId: "c5", confirmName: "Old Clinic" });
    expect(eraseKey({ kind: "company", id: "c5" })).toBe("erase:company:c5");
  });
  it("the '<name> was erased.' line survives the reload once, then is gone", async () => {
    const { rememberErased, takeErased } = await import("@/app/admin/deleting");
    const m = new Map<string, string>();
    const store = { setItem: (k: string, v: string) => void m.set(k, v), getItem: (k: string) => m.get(k) ?? null, removeItem: (k: string) => void m.delete(k) };
    rememberErased(() => store, "Night Shift");
    expect(takeErased(() => store)).toBe("Night Shift");
    expect(takeErased(() => store)).toBeNull();
    // Storage turned off: no line, no error.
    const off = () => { throw new Error("SecurityError"); };
    expect(() => rememberErased(off, "Night Shift")).not.toThrow();
    expect(takeErased(off)).toBeNull();
  });
  it("the page wires it: show() forgets the old panel's preview and error; errors stay with their panel; success reloads", () => {
    const v = src("companies-view.tsx");
    expect(v.match(/setOpen\(/g)?.length).toBe(1);
    expect(v).toMatch(/const show = \(o: Open\) => \{[^}]*eraseGuard\.invalidate\(o\);[^}]*setPreview\(null\);[^}]*setEraseError\(null\);[^}]* setOpen\(o\); \};/);
    expect(v).toMatch(/loadPreviewFor\(eraseTarget, eraseGuard, /);
    expect(v).toMatch(/req\.send\(eraseRoute\(d\), eraseBody\(d, confirmName\), "POST"\)/);
    expect(v).toMatch(/if \(r\.ok\) \{ rememberErased\(\(\) => window\.sessionStorage, name\); window\.location\.reload\(\); return; \}/);
    expect(v).toMatch(/if \(eraseGuard\.isCurrent\(t\)\) setEraseError\(r\.error\)/);
    expect(v).toMatch(/takeErased\(/);
    expect(v).toContain("<ErasedLine name={erasedName} />");
  });
});

describe("card #719 2b: an erased schedule's old address", () => {
  it("/go?erased=1 says it was erased for good and its address stays reserved", async () => {
    const mod = await import("@/app/go/page");
    const html = text(renderToStaticMarkup(await mod.default({ searchParams: Promise.resolve({ erased: "1" }) })));
    expect(html).toContain("data-schedule-erased");
    expect(html).toContain("This schedule was erased");
    expect(html).toContain("Its data was erased for good and can't be restored. Its address stays reserved, so it never leads to another schedule.");
    expect(html).toMatch(/<a[^>]*href="\/go"[^>]*>Go to your schedules<\/a>/);
    expect(html).not.toContain("A server administrator can restore it");
    const deleted = text(renderToStaticMarkup(await mod.default({ searchParams: Promise.resolve({ deleted: "1" }) })));
    expect(deleted).toContain("This schedule was deleted");
  });
});
