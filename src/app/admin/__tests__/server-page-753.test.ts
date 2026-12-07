import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #753 slice A: the server's own settings live on Admin › Server, tied to no company or schedule:
// this server (name and id), its sign-in rules, its automatic backup, and the logins backup (download and
// restore). A schedule's Settings no longer holds any of them; a server administrator gets a link there.

vi.mock("next/navigation", () => ({
  redirect: (to: string) => { throw new Error(`redirect ${to}`); },
  notFound: () => { throw new Error("not found"); },
  useRouter: () => ({ refresh() {}, push() {} }),
  usePathname: () => "/admin/server",
}));
vi.mock("@/app/nav-header", () => ({ NavHeader: () => null }));
const session = vi.hoisted(() => ({ value: { loginId: "l1", isServerAdmin: true } as Record<string, unknown> }));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async () => session.value }));
vi.mock("@/lib/directory/manage-overview", () => ({
  manageOverview: async () => ({ companies: [], admins: [], schedules: [], rebuilding: [], deleted: [], erased: [], firstScheduleId: "s0", firstCompanyId: "c0" }),
}));
vi.mock("@/lib/directory/logins", () => ({ schedulesForLogin: async () => [] }));
// Card #613: the Servers section and this server's page read the server's own data.
vi.mock("@/lib/directory/server-overview", () => ({ thisServer: async () => ({ id: "a".repeat(24), name: "Main Server", admins: [{ id: "l1", name: "Alex Admin", email: "user-1@example.com" }] }) }));
// Card #613 slice 2: the Admin home also lists the other servers (none here).
vi.mock("@/lib/directory/other-servers", async (orig) => ({ ...(await orig<typeof import("@/lib/directory/other-servers")>()), listOtherServers: async () => [] }));

const src = (p: string) => readFileSync(path.resolve(__dirname, "../../..", p), "utf8");

beforeEach(() => { session.value = { loginId: "l1", isServerAdmin: true }; });

describe("Admin › Server holds the server's own settings", () => {
  it("shows this server, its sign-in rules, its automatic backup and the logins backup to a server administrator", async () => {
    const html = renderToStaticMarkup(await (await import("@/app/admin/server/page")).default());
    for (const d of ["data-server-identity", "data-server-security", "data-server-backup", "data-logins-backup"]) expect(html, d).toContain(d);
    expect(html).toMatch(/data-server-identity[\s\S]*data-server-security[\s\S]*data-server-backup[\s\S]*data-logins-backup/);
  });

  it("is not found for anyone else", async () => {
    session.value = { loginId: "l2", isServerAdmin: false };
    // Someone with no company to manage goes to their schedules first (loadManaged); never the page.
    await expect((await import("@/app/admin/server/page")).default()).rejects.toThrow(/not found|redirect \/go/);
  });

  it("the server's panels read and write the server's own routes", () => {
    expect(src("app/admin/server/server-settings.tsx")).toMatch(/"\/api\/server\/name"/);
    expect(src("app/admin/server/logins-backup-panel.tsx")).toMatch(/"\/api\/backup\/directory"/);
    expect(src("app/admin/server/logins-backup-panel.tsx")).toMatch(/"\/api\/server\/backup\/restore"/); // card #753 E1: one part of a server file
    expect(src("app/admin/server/server-settings.tsx")).toMatch(/api="\/api\/server\/backup\/auto"/);
    // Review W2: the save sends back the version of the settings the page shows (a stale page gets a 409).
    expect(src("app/settings/auto-backup-section.tsx")).toMatch(/versionAtLoad: view\.version/);
  });
});

describe("a schedule's Settings no longer holds the server's settings", () => {
  it("no sign-in rules, no logins backup download or restore; a server administrator gets a link to Admin › Server", () => {
    const page = src("app/settings/settings-page.tsx");
    expect(page).not.toMatch(/<ServerSecuritySection \/>/);
    expect(page).not.toMatch(/ServerSecurityPanel/);
    const panel = src("app/settings/backup-panel.tsx");
    expect(panel).not.toMatch(/\/api\/backup\/directory/);
    expect(panel).toMatch(/data-server-settings-link/);
    expect(panel).toMatch(/\$\{BASE_PATH\}\/admin\/server/);
  });
});
