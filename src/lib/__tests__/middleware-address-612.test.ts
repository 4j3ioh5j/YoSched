import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Card #612 S3a: the middleware turns a schedule address into the header the resolver reads,
// strips any such header a client sends, and sends old unprefixed addresses through /go.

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
const SPOOF = { "x-yosched-schedule": "acme/main" };

beforeEach(() => { h.session = { user: { id: "login1" } }; });

describe("card #612 S3a middleware", () => {
  it("strips a spoofed schedule header on directory paths, Auth.js included", async () => {
    for (const p of ["/yosched/api/auth/session", "/yosched/api/auth/pre-check", "/yosched/login", "/yosched/account", "/yosched/api/backup/directory"]) {
      for (const signedIn of [true, false]) {
        h.session = signedIn ? { user: { id: "login1" } } : null;
        const res = await run(p, { headers: SPOOF });
        if (res.status >= 300 && res.status < 400) continue; // a sign-in redirect forwards nothing
        expect(forwarded(res, "x-yosched-schedule"), p).toBeNull();
        expect(overrideList(res), p).not.toContain("x-yosched-schedule");
        expect(overrideList(res).length, `${p} forwards an explicit header list`).toBeGreaterThan(0);
      }
    }
  });

  it("the matcher covers /api/auth now", async () => {
    // Compiled the way Next compiles it under the basePath (card #674 lists "/" on its own too).
    const { config } = await import("@/middleware");
    const info = (await import("next/dist/build/analysis/get-page-static-info")) as unknown as { getMiddlewareMatchers: (m: unknown, c: unknown) => { regexp: string }[] };
    const res = info.getMiddlewareMatchers(config.matcher, { basePath: "/yosched", i18n: null }).map((m) => new RegExp(m.regexp));
    const test = (p: string) => res.some((re) => re.test(p));
    expect(test("/yosched/api/auth/session")).toBe(true);
    expect(test("/yosched/main/main/settings")).toBe(true);
    expect(test("/yosched/_next/static/chunk.js")).toBe(false);
  });

  it("a prefixed address: rewrite to the page, our header, and the last-schedule cookie", async () => {
    const res = await run("/yosched/main/nights/settings?tab=2", { headers: SPOOF });
    expect(new URL(res.headers.get("x-middleware-rewrite")!).pathname).toBe("/yosched/settings");
    expect(new URL(res.headers.get("x-middleware-rewrite")!).search).toBe("?tab=2");
    expect(forwarded(res, "x-yosched-schedule")).toBe("main/nights");
    const cookie = res.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(/yosched_last=main%2Fnights|yosched_last=main\/nights/);
    expect(cookie).toMatch(/Path=\/yosched/i);
    expect(cookie).toMatch(/HttpOnly/i);
    expect(cookie).toMatch(/SameSite=lax/i);
  });

  it("a prefixed API is rewritten too", async () => {
    const res = await run("/yosched/main/main/api/settings/time-zone", { method: "GET" });
    expect(new URL(res.headers.get("x-middleware-rewrite")!).pathname).toBe("/yosched/api/settings/time-zone");
    expect(forwarded(res, "x-yosched-schedule")).toBe("main/main");
  });

  it("an old unprefixed page goes through /go, with its path and query", async () => {
    const res = await run("/yosched/settings?tab=2");
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.pathname).toBe("/yosched/go");
    expect(loc.searchParams.get("to")).toBe("/settings?tab=2");
  });

  it("'/' signed in goes to /go; signed out it is the landing page", async () => {
    const res = await run("/yosched");
    expect(res.status).toBe(307);
    expect(new URL(res.headers.get("location")!).pathname).toBe("/yosched/go");
    h.session = null;
    const out = await run("/yosched");
    expect(out.headers.get("x-middleware-rewrite")).toBeNull();
    expect(out.status).toBe(200);
  });

  it("an old unprefixed API is not found (JSON 404), never a redirect; a POST to an old page too", async () => {
    const res = await run("/yosched/api/settings/time-zone");
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toMatch(/json/);
    const post = await run("/yosched/settings", { method: "POST" });
    expect(post.status).toBe(404);
  });

  it("signed out: a schedule page goes to sign-in with the full address to come back to", async () => {
    h.session = null;
    const res = await run("/yosched/main/main/settings");
    expect(res.status).toBe(307);
    const loc = new URL(res.headers.get("location")!);
    expect(loc.pathname).toBe("/yosched/login");
    expect(loc.searchParams.get("callbackUrl")).toBe("/main/main/settings");
    // Card #613 3c (review #5437 follow-up): the query comes back too.
    const q = new URL((await run("/yosched/main/main/staff?month=2026-12")).headers.get("location")!);
    expect(q.searchParams.get("callbackUrl")).toBe("/main/main/staff?month=2026-12");
  });

  it("signed out: Auth.js and the sign-in checks are reachable", async () => {
    h.session = null;
    for (const p of ["/yosched/api/auth/session", "/yosched/api/auth/csrf", "/yosched/api/auth/providers", "/yosched/api/auth/callback/credentials", "/yosched/api/auth/pre-check"]) {
      const res = await run(p);
      expect(res.status, p).toBe(200);
      expect(res.headers.get("location"), p).toBeNull();
    }
  });

  it("a forced password change sends schedule pages to /account, not its APIs", async () => {
    h.session = { user: { id: "login1", mustChangePassword: true } };
    const page = await run("/yosched/main/main/settings");
    expect(page.status).toBe(307);
    expect(new URL(page.headers.get("location")!).pathname).toBe("/yosched/account");
    const api = await run("/yosched/main/main/api/settings/time-zone");
    expect(api.headers.get("location")).toBeNull();
  });
});
