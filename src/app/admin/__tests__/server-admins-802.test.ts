import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Card #802: the server's page lists its administrators with Add server administrator beside the heading and
// Remove on each row, but no Remove while there is only one (the server refuses the last one anyway).
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }), usePathname: () => "/admin/server" }));

const two = [{ id: "l1", name: "Alex Admin", email: "user-1@example.com" }, { id: "l7", name: "Blair Operator", email: null }];

describe("the server administrators on the server's page (card #802)", () => {
  it("shows Add, a Remove on each row, and marks the signed-in person", async () => {
    const { ServerAdmins } = await import("@/app/admin/server/server-admins");
    const html = renderToStaticMarkup(createElement(ServerAdmins, { admins: two, me: "l1" }));
    expect(html).toContain("data-add-admin-open");
    expect(html).toContain(">Add server administrator<");
    expect(html).toContain('data-remove-admin="l1"');
    expect(html).toContain('data-remove-admin="l7"');
    expect(html).toMatch(/Alex Admin<\/span><span[^>]*>\(you\)/);
    expect(html).not.toMatch(/Blair Operator<\/span><span[^>]*>\(you\)/);
    expect(html).toContain("user-1@example.com");
  });

  it("offers no Remove when there is only one server administrator", async () => {
    const { ServerAdmins } = await import("@/app/admin/server/server-admins");
    const html = renderToStaticMarkup(createElement(ServerAdmins, { admins: [two[0]], me: "l1" }));
    expect(html).toContain("data-add-admin-open");
    expect(html).not.toContain("data-remove-admin");
  });
});
