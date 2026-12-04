import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Card #683: the middleware tells a PAGE the rest of its address (so an old address can forward
// with its path and query) and remembers the last schedule only for pages. An API call, or a POST,
// from a tab left open on an old address carries neither; a client can never send the header itself.

const h = vi.hoisted(() => ({ session: null as null | { user: Record<string, unknown> } }));
vi.mock("next-auth", () => ({
  default: () => ({ auth: (fn: (r: unknown) => unknown) => (req: { auth?: unknown }) => { req.auth = h.session; return fn(req); } }),
}));

import middleware from "@/middleware";

type Mw = (req: NextRequest) => Promise<Response> | Response;
const run = async (url: string, init: { method?: string; headers?: Record<string, string> } = {}) =>
  (middleware as unknown as Mw)(new NextRequest(new URL(url, "http://localhost"), { method: init.method, headers: init.headers, nextConfig: { basePath: "/yosched" } }));

const forwarded = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);
const overrideList = (res: Response) => (res.headers.get("x-middleware-override-headers") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const SPOOF = { "x-yosched-schedule": "acme/main", "x-yosched-rest": "/evil" };

beforeEach(() => { h.session = { user: { id: "login1" } }; });

describe("card #683 middleware: the rest of the address, for pages only", () => {
  it("a page (GET, HEAD) gets the rest with its query, and the last-schedule cookie", async () => {
    for (const method of ["GET", "HEAD"]) {
      const res = await run("/yosched/main/nights/staff/list?m=2026-12", { method, headers: SPOOF });
      expect(forwarded(res, "x-yosched-rest"), method).toBe("/staff/list?m=2026-12");
      expect(res.headers.get("set-cookie") ?? "", method).toMatch(/yosched_last=/);
    }
    const root = await run("/yosched/main/nights");
    expect(forwarded(root, "x-yosched-rest")).toBe("/");
  });

  it("an API call or a POST: no rest header (even a spoofed one), no cookie", async () => {
    for (const [url, method] of [["/yosched/main/nights/api/settings", "GET"], ["/yosched/main/nights/api", "GET"], ["/yosched/main/nights/settings", "POST"]]) {
      const res = await run(url, { method, headers: SPOOF });
      expect(forwarded(res, "x-yosched-rest"), `${method} ${url}`).toBeNull();
      expect(overrideList(res), `${method} ${url}`).not.toContain("x-yosched-rest");
      expect(res.headers.get("set-cookie") ?? "", `${method} ${url}`).not.toMatch(/yosched_last=/);
      expect(forwarded(res, "x-yosched-schedule")).toBe("main/nights");
    }
  });

  it("a directory path never forwards a client's rest header", async () => {
    for (const p of ["/yosched/account", "/yosched/api/dir/schedules", "/yosched/go"]) {
      const res = await run(p, { headers: SPOOF });
      if (res.status >= 300 && res.status < 400) continue;
      expect(forwarded(res, "x-yosched-rest"), p).toBeNull();
      expect(overrideList(res), p).not.toContain("x-yosched-rest");
    }
  });
});
