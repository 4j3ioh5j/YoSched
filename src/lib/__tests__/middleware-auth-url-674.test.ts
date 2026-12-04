import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Card #674: on the live server AUTH_URL is set, and Auth.js then hands the middleware a copy of
// the request rebuilt from its URL text with the public origin (next-auth/lib/env.js reqWithEnvURL).
// That copy has lost Next's basePath. A signed-in schedule address must still be rewritten to the
// page INSIDE /yosched on the request's own host, never to the site's root (it was a 404).

const PUBLIC = "https://public.example";
const h = vi.hoisted(() => ({ session: null as null | { user: Record<string, unknown> } }));
vi.mock("next-auth", async () => {
  const { NextRequest: NR } = await import("next/server");
  return {
    default: () => ({
      auth: (fn: (r: unknown) => unknown) => (req: NextRequest) => {
        // What next-auth does when AUTH_URL is set: new NextRequest(href with the env origin, req).
        const copy = new NR(req.nextUrl.href.replace(req.nextUrl.origin, PUBLIC), req) as NextRequest & { auth?: unknown };
        copy.auth = h.session;
        return fn(copy);
      },
    }),
  };
});

import middleware from "@/middleware";

type Mw = (req: NextRequest, ev?: unknown) => Promise<Response> | Response;
const run = async (url: string) =>
  (middleware as unknown as Mw)(new NextRequest(new URL(url, "http://localhost:3000"), { nextConfig: { basePath: "/yosched" } }), {});

beforeEach(() => { h.session = { user: { id: "login1" } }; });

describe("card #674: the middleware behind AUTH_URL", () => {
  it("the copy Auth.js hands over really has lost the basePath (the premise)", () => {
    const orig = new NextRequest("http://localhost:3000/yosched/main/main", { nextConfig: { basePath: "/yosched" } });
    const copy = new NextRequest(orig.nextUrl.href.replace(orig.nextUrl.origin, PUBLIC), orig);
    expect(orig.nextUrl.basePath).toBe("/yosched");
    expect(copy.nextUrl.basePath).toBe("");
    expect(copy.nextUrl.pathname).toBe("/yosched/main/main");
  });

  it.each([
    ["/yosched/main/main", "/yosched", ""],
    ["/yosched/main/main/", "/yosched", ""],
    ["/yosched/main/main/settings?tab=2", "/yosched/settings", "?tab=2"],
    ["/yosched/main/main/api/settings/time-zone", "/yosched/api/settings/time-zone", ""],
  ])("%s is rewritten inside the app, on the request's own host", async (url, path, search) => {
    const res = await run(url);
    const target = new URL(res.headers.get("x-middleware-rewrite")!);
    expect(target.origin).toBe("http://localhost:3000");
    expect(target.pathname.replace(/(.)\/$/, "$1")).toBe(path); // "/yosched/" and "/yosched" are the same page
    expect(target.search).toBe(search);
    expect(res.headers.get("x-middleware-request-x-yosched-schedule")).toBe("main/main");
  });

  it("a signed-out home page passes through to the public landing page (no redirect)", async () => {
    h.session = null;
    for (const url of ["/yosched", "/yosched/"]) {
      const res = await run(url);
      expect(res.headers.get("location"), url).toBeNull();
      expect(res.headers.get("x-middleware-rewrite"), url).toBeNull();
      expect(res.headers.get("x-middleware-next"), url).toBe("1");
    }
  });

  it("redirects keep the public origin and the /yosched prefix", async () => {
    const home = await run("/yosched");
    expect(home.headers.get("location")).toBe(`${PUBLIC}/yosched/go`);
    const old = await run("/yosched/staff");
    expect(old.headers.get("location")).toBe(`${PUBLIC}/yosched/go?to=%2Fstaff`);
    h.session = null;
    const out = await run("/yosched/main/main/settings");
    const loc = new URL(out.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(`${PUBLIC}/yosched/login`);
    expect(loc.searchParams.get("callbackUrl")).toBe("/main/main/settings");
  });
});
