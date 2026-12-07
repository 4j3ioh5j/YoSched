import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Card #753 slice G (PLAN T5): Admin › Server shows the server's public address, the install value, or says it is
// not set and what that costs. The page reads it on the server and hands it to the panel.

const src = (p: string) => readFileSync(path.resolve(__dirname, "../../..", p), "utf8");

describe("the Server page shows the public address, slice G", () => {
  it("shows the address when the server has one", async () => {
    const { PublicAddressLine } = await import("@/app/admin/server/server-settings");
    const html = renderToStaticMarkup(createElement(PublicAddressLine, { address: "https://sched.example/yosched" }));
    expect(html).toContain("Public address");
    expect(html).toContain("https://sched.example/yosched");
    expect(html).toMatch(/data-public-address=""/);
    expect(html).toMatch(/Set when the server is installed/);
    expect(html).not.toMatch(/Not set/);
  });

  it("says it is not set, and what it is needed for, when there is none", async () => {
    const { PublicAddressLine } = await import("@/app/admin/server/server-settings");
    const html = renderToStaticMarkup(createElement(PublicAddressLine, { address: null }));
    expect(html).toMatch(/Not set\. Sign-in links and search listings need it/);
    expect(html).toMatch(/data-public-address-missing=""/);
  });

  it("the page reads it on the server and passes it to the panel", () => {
    const page = src("app/admin/server/page.tsx");
    expect(page).toMatch(/import \{ publicAddress \} from "@\/lib\/public-address";/);
    // Card #613: read once; the page's header shows it too.
    expect(page).toMatch(/const address = publicAddress\(\)\?\.siteUrl \?\? null;/);
    expect(page).toMatch(/<ServerSettings publicAddress=\{address\} \/>/);
    expect(src("app/admin/server/server-settings.tsx")).toMatch(/<PublicAddressLine address=\{publicAddress\} \/>/);
  });
});
