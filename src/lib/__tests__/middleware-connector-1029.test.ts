import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";

// Card #1029 S1: a spreadsheet connector call has no sign-in cookie. The middleware lets it through to its route
// (which checks the key) ONLY for a schedule's /api/connector/… with a Bearer header; it still strips the client's
// own schedule header and sets it from the address. Everything else without a session is sent to sign in, as before.

const h = vi.hoisted(() => ({ session: null as null | { user: Record<string, unknown> } }));
vi.mock("next-auth", () => ({
  default: () => ({ auth: (fn: (r: unknown) => unknown) => (req: { auth?: unknown }) => { req.auth = h.session; return fn(req); } }),
}));

import middleware from "@/middleware";

type Mw = (req: NextRequest) => Promise<Response> | Response;
const run = async (url: string, headers: Record<string, string> = {}, method = "GET") =>
  (middleware as unknown as Mw)(new NextRequest(new URL(url, "http://localhost"), { method, headers, nextConfig: { basePath: "/yosched" } }));
const forwarded = (res: Response, name: string) => res.headers.get(`x-middleware-request-${name}`);
const toLogin = (res: Response) => res.status >= 300 && res.status < 400 && /\/yosched\/login/.test(res.headers.get("location") ?? "");
const KEY = { authorization: "Bearer ysk_000000000000000000000000_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" };
const SPOOF = { "x-yosched-schedule": "other/schedule", "x-yosched-rest": "/evil" };

beforeEach(() => { h.session = null; });

describe("card #1029 middleware: connector calls", () => {
  it("a schedule's /api/connector/… with a Bearer key and no session reaches its route, the schedule set from the address", async () => {
    for (const [url, method] of [["/yosched/main/nights/api/connector/ping", "GET"], ["/yosched/main/nights/api/connector/send", "POST"], ["/yosched/main/nights/api/connector", "GET"]]) {
      const res = await run(url, { ...KEY, ...SPOOF }, method);
      expect(toLogin(res), url).toBe(false);
      expect(res.status, url).toBeLessThan(300);
      expect(forwarded(res, "x-yosched-schedule"), url).toBe("main/nights");
      expect(forwarded(res, "x-yosched-rest"), url).toBeNull();
    }
  });

  it("no Bearer, another scheme, or a path that only looks like the connector's: sent to sign in", async () => {
    const cases: [string, Record<string, string>][] = [
      ["/yosched/main/nights/api/connector/ping", {}],
      ["/yosched/main/nights/api/connector/ping", { authorization: "Basic abc" }],
      ["/yosched/main/nights/api/connector/ping", { authorization: "Bearer " }],
      ["/yosched/main/nights/api/connectorx", KEY],
      ["/yosched/main/nights/api/schedule/merge/start", KEY],
      ["/yosched/main/nights/settings", KEY],
      ["/yosched/main/nights", KEY],
    ];
    for (const [url, hdr] of cases) expect(toLogin(await run(url, hdr)), `${url} ${JSON.stringify(hdr)}`).toBe(true);
  });

  it("a directory path with a Bearer key is not let through (connector routes live under a schedule)", async () => {
    for (const url of ["/yosched/api/connector/ping", "/yosched/api/dir/schedules", "/yosched/account"]) {
      expect(toLogin(await run(url, KEY)), url).toBe(true);
    }
  });

  it("a signed-in browser is unchanged (its connector call still reaches the route, which refuses a cookie)", async () => {
    h.session = { user: { id: "login1" } };
    const res = await run("/yosched/main/nights/api/connector/ping", SPOOF);
    expect(toLogin(res)).toBe(false);
    expect(forwarded(res, "x-yosched-schedule")).toBe("main/nights");
  });
});
