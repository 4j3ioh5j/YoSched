import { describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

// Card #613 slice 3c: the company page's switch and "Undo the switch" (server administrators), the "Moved to" tag on
// the company lists, and /go's notice for a person whose only schedules moved.
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {}, push() {} }), usePathname: () => "/admin/north" }));

const COMPANY = { id: "c1", slug: "north", name: "Example North" };
const SERVERS = [{ id: "os1", name: "South", address: "https://south.example.com" }];
const AT = "2026-12-08T10:05:00.000Z";
const FROZEN = { toName: "South", toAddress: "https://south.example.com", frozenAt: AT, updatedAt: AT, switched: false, toCompanySlug: null, movedAt: null };
const SWITCHED = { ...FROZEN, switched: true, toCompanySlug: "neo", movedAt: "2026-12-08T11:30:00.000Z" };
const text = (html: string) => html.replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");

describe("card #613 3c: the company page's switch", () => {
  it("frozen: step 3 is the switch, with the company's address on the new server (this one's, to start)", async () => {
    const { CompanyMoveSection } = await import("@/app/admin/[company]/company-move");
    const html = text(renderToStaticMarkup(createElement(CompanyMoveSection, { company: COMPANY, move: FROZEN, servers: SERVERS })));
    expect(html).toContain("data-switch-open");
    expect(html).not.toContain("Coming in a later update");
    const open = text(renderToStaticMarkup(createElement(CompanyMoveSection, { company: COMPANY, move: FROZEN, servers: SERVERS, initialOpen: "switch" })));
    expect(open).toContain("data-switch-form");
    const input = open.match(/<input[^>]*data-switch-slug[^>]*>/)?.[0] ?? "";
    expect(input).toContain('value="north"');
    expect(open).toContain("https://south.example.com/yosched/");
    expect(open).toContain("keeps each schedule's address");
  });

  it("switched: where its pages lead now, since when, and Undo the switch; no Unfreeze", async () => {
    const { CompanyMoveSection } = await import("@/app/admin/[company]/company-move");
    const html = text(renderToStaticMarkup(createElement(CompanyMoveSection, { company: COMPANY, move: SWITCHED, servers: SERVERS })));
    expect(html).toContain("Moved to South since Tue 2026-12-08 11:30 UTC");
    expect(html).toMatch(/<a [^>]*href="https:\/\/south\.example\.com\/yosched\/neo\/schedules"[^>]*target="_blank"/);
    expect(html).toContain("data-undo-switch-open");
    expect(html).not.toContain("data-unfreeze-open");
    expect(html).not.toContain("data-switch-open");
    const open = text(renderToStaticMarkup(createElement(CompanyMoveSection, { company: COMPANY, move: SWITCHED, servers: SERVERS, initialOpen: "undo-switch" })));
    expect(open).toContain("data-undo-switch-form");
    expect(open).toContain("frozen");
  });
});

describe("card #613 3c: the company lists", () => {
  it("a switched company's row says where it moved, with its new address; a frozen one says Moving", async () => {
    const { companyCounts, companyRows } = await import("@/app/admin/list-rows");
    const o = { companies: [COMPANY, { id: "c2", slug: "west", name: "Example West" }, { id: "c3", slug: "east", name: "Example East" }], schedules: [], admins: [] };
    const moves = new Map([["c1", { ...SWITCHED }], ["c3", { ...FROZEN }]]);
    const rows = companyRows(companyCounts(o, moves));
    expect(rows.map((r) => r.tag ?? null)).toEqual(["Moved to South", null, "Moving"]);
    expect(rows[0].meta).toContain("https://south.example.com/yosched/neo");
    // The row still opens the company's page here (where Undo the switch is).
    expect(rows[0].href).toBe(rows[1].href.replace("west", "north"));
  });
});

describe("card #613 3c: /go when every schedule of a person moved", () => {
  it("says where each company moved, with a link", async () => {
    const { MovedNotice } = await import("@/app/go/moved-notice");
    const html = text(renderToStaticMarkup(createElement(MovedNotice, { movedTo: [{ toName: "South", href: "https://south.example.com/yosched/neo/schedules" }] })));
    expect(html).toContain("Your company moved to South");
    expect(html).toMatch(/<a [^>]*href="https:\/\/south\.example\.com\/yosched\/neo\/schedules"/);
    expect(html).toContain("data-company-moved");
  });
});
