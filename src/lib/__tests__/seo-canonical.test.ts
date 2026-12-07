import { describe, it, expect, afterEach, vi } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import nextConfig from "../../../next.config";
import { canonicalUrl } from "../public-address";
import sitemap from "../../app/sitemap";
import robots from "../../app/robots";

// Card #753 slice G (PLAN T2): every absolute address comes from the install's public address (AUTH_URL in the
// server's settings file), read when used. Without one, the app leaves the address out rather than guess.

const SITE = "https://sched.example/yosched";
const src = (p: string) => readFileSync(path.resolve(__dirname, "../..", p), "utf8");
afterEach(() => { vi.unstubAllEnvs(); });
const set = (v = "https://sched.example") => vi.stubEnv("AUTH_URL", v);

describe("canonicalUrl", () => {
  it("maps the app root to the public address with no trailing slash", () => {
    set();
    expect(canonicalUrl("/")).toBe(SITE);
  });

  it("appends sub-paths", () => {
    set();
    expect(canonicalUrl("/privacy")).toBe(`${SITE}/privacy`);
  });

  it("never emits a trailing slash, however the caller writes the route", () => {
    set();
    expect(canonicalUrl("/privacy/")).toBe(canonicalUrl("/privacy"));
    expect(canonicalUrl("//")).toBe(canonicalUrl("/"));
  });

  it("rejects a route that isn't basePath-relative", () => {
    set();
    expect(() => canonicalUrl("privacy")).toThrow();
    // An absolute URL would silently produce "https://sched.example/yoschedhttps://..."
    expect(() => canonicalUrl("https://evil.example/")).toThrow();
  });

  it("follows the install value without a rebuild, and is null without one", () => {
    set("https://other.example/");
    expect(canonicalUrl("/")).toBe("https://other.example/yosched");
    vi.stubEnv("AUTH_URL", "");
    expect(canonicalUrl("/")).toBeNull();
    expect(() => canonicalUrl("privacy")).toThrow();
  });
});

describe("sitemap", () => {
  it("lists only canonical URLs (so it can never disagree with rel=canonical)", () => {
    set();
    const entries = sitemap();
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect(entry.url).toBe(canonicalUrl(entry.url.slice(SITE.length) || "/"));
      expect(entry.url.endsWith("/")).toBe(false);
    }
  });

  it("does not advertise the noindex login page", () => {
    set();
    expect(sitemap().map((e) => e.url)).not.toContain(canonicalUrl("/login"));
  });

  it("is empty when the server has no public address", () => {
    vi.stubEnv("AUTH_URL", "");
    expect(sitemap()).toEqual([]);
  });
});

describe("robots.txt sitemap pointer", () => {
  it("points at the sitemap under the public address, and is left out without one", () => {
    set();
    expect(robots().sitemap).toBe(`${SITE}/sitemap.xml`);
    vi.stubEnv("AUTH_URL", "");
    expect(robots().sitemap).toBeUndefined();
    expect(robots().rules).toBeDefined();
  });

  it("robots and sitemap are worked out per request, so they follow the value the server started with", () => {
    expect(src("app/robots.ts")).toMatch(/export const dynamic = "force-dynamic"/);
    expect(src("app/sitemap.ts")).toMatch(/export const dynamic = "force-dynamic"/);
  });
});

describe("page metadata", () => {
  it("the root metadata names the public address only when there is one", async () => {
    const { rootMetadata } = await import("@/lib/site-metadata");
    set();
    const m = rootMetadata();
    expect(String(m.metadataBase)).toBe(`${SITE}`);
    expect((m.openGraph as { url?: string }).url).toBe(SITE);
    vi.stubEnv("AUTH_URL", "");
    const none = rootMetadata();
    expect(none.metadataBase).toBeUndefined();
    expect((none.openGraph as { url?: string }).url).toBeUndefined();
    expect(none.title).toEqual(m.title);
  });

  it("a page's canonical is its address under the public address, and absent without one", async () => {
    const { pageMetadata } = await import("@/lib/site-metadata");
    set();
    expect(pageMetadata("/privacy", { title: "Privacy" })).toEqual({ title: "Privacy", alternates: { canonical: `${SITE}/privacy` } });
    vi.stubEnv("AUTH_URL", "");
    expect(pageMetadata("/privacy", { title: "Privacy" })).toEqual({ title: "Privacy" });
  });

  it("layout, home and privacy work their metadata out per request through those builders", () => {
    expect(src("app/layout.tsx")).toMatch(/export function generateMetadata\(\): Metadata \{\s*return rootMetadata\(\);/);
    expect(src("app/page.tsx")).toMatch(/export function generateMetadata\(\): Metadata \{\s*return pageMetadata\("\/"\);/);
    expect(src("app/privacy/page.tsx")).toMatch(/export function generateMetadata\(\): Metadata \{\s*return pageMetadata\("\/privacy"/);
    for (const f of ["app/layout.tsx", "app/page.tsx", "app/privacy/page.tsx"]) expect(src(f)).not.toMatch(/export const metadata\b/);
  });
});

// Regression guard for b3456e0, reverted in the same session.
//
// A hostname-keyed `X-Robots-Tag: noindex` rule was added here to stop the tunnel alias
// (app-yosched.yologiq.com) being indexed alongside the apex. It noindexed the APEX in
// production: this origin sees an identical `Host` (rewritten by the tunnel) and never
// receives `X-Forwarded-Host: yologiq.com` (Cloudflare rewrites X-Forwarded-* inbound),
// so "is this the apex?" is simply not answerable here.
//
// Until the alias is suppressed upstream (handoff #510), this app must never emit
// X-Robots-Tag at all — emitting it unconditionally deindexes the real page.
describe("next.config headers", () => {
  it("never emits X-Robots-Tag — the origin cannot identify the apex, see comment", async () => {
    const rules = await nextConfig.headers!();
    const robotsHeaders = rules.flatMap((r) => r.headers.filter((h) => /^x-robots-tag$/i.test(h.key)));
    expect(robotsHeaders).toEqual([]);
  });

  it("still ships the baseline security headers on every path", async () => {
    const rules = await nextConfig.headers!();
    const rule = rules.find((r) => r.source === "/:path*");
    expect(rule?.headers.map((h) => h.key)).toEqual(
      expect.arrayContaining([
        "Strict-Transport-Security",
        "X-Content-Type-Options",
        "X-Frame-Options",
        "Referrer-Policy",
        "Permissions-Policy",
      ]),
    );
  });
});
