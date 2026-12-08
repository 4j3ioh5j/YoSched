import { describe, it, expect, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { prefixFetchPath, schedulePrefixOf, ScheduleFetchError } from "@/lib/fetch-prefix";
import { schedGet, schedSet, schedKey, setStorageScope } from "@/lib/sched-storage";
import { safeAppPath } from "@/lib/address";

// Card #612 S3a (B10): the browser keeps to the schedule a page was loaded for.

describe("fetch: where an app-absolute request goes", () => {
  const A = "/acme/icu";
  it("the schedule prefix of a page address", () => {
    expect(schedulePrefixOf("/yosched/acme/icu/staff")).toBe(A);
    expect(schedulePrefixOf("/yosched/acme/icu")).toBe(A);
    expect(schedulePrefixOf("/yosched/account")).toBeNull();
    expect(schedulePrefixOf("/yosched")).toBeNull();
    expect(schedulePrefixOf("/yosched/api/x")).toBeNull();
  });
  it("a schedule API goes under the schedule the page was loaded for", () => {
    expect(prefixFetchPath("/api/staff?x=1", A, A)).toBe("/yosched/acme/icu/api/staff?x=1");
  });
  it("directory APIs, directory pages and assets go under the base path only", () => {
    for (const p of ["/api/auth/pre-check", "/api/dir/security-settings", "/api/backup/initial", "/api/backup/directory", "/account", "/favicon.ico", "/_next/x.js"]) {
      expect(prefixFetchPath(p, A, A), p).toBe(`/yosched${p}`);
      expect(prefixFetchPath(p, null, null), p).toBe(`/yosched${p}`);
    }
  });
  it("already prefixed, other sites and relative paths are left alone", () => {
    for (const p of ["/yosched/api/auth/session", "https://example.com/api/x", "//example.com/api/x", "api/x"]) expect(prefixFetchPath(p, A, A)).toBe(p);
  });
  it("a schedule API from a page with no schedule, or after the address changed schedule, is refused", () => {
    expect(() => prefixFetchPath("/api/staff", null, null)).toThrow(ScheduleFetchError);
    expect(() => prefixFetchPath("/api/staff", A, "/acme/er")).toThrow(ScheduleFetchError);
    expect(() => prefixFetchPath("/api/staff", A, null)).toThrow(ScheduleFetchError);
  });
});

describe("storage: one schedule's keys", () => {
  const mem = () => { const m = new Map<string, string>(); return { m, getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), removeItem: (k: string) => void m.delete(k) }; };
  afterEach(() => setStorageScope(null));
  it("keys carry the schedule id", () => {
    setStorageScope({ id: "sA", first: false });
    expect(schedKey("yosched:showRequests")).toBe("yosched:sA:showRequests");
    expect(schedKey("yosched.exportFormat")).toBe("yosched:sA:exportFormat");
  });
  it("the first schedule takes over the old shared value once; another schedule never sees it", () => {
    const s = mem();
    s.setItem("yosched:showRequests", "true");
    setStorageScope({ id: "sB", first: false });
    expect(schedGet(s, "yosched:showRequests")).toBeNull();
    setStorageScope({ id: "sA", first: true });
    expect(schedGet(s, "yosched:showRequests")).toBe("true");
    expect(s.m.get("yosched:sA:showRequests")).toBe("true");
    s.setItem("yosched:showRequests", "false"); // an old tab writes the old key later: ignored now
    expect(schedGet(s, "yosched:showRequests")).toBe("true");
  });
  it("writes stay in the schedule", () => {
    const s = mem();
    setStorageScope({ id: "sA", first: true });
    schedSet(s, "yosched:requestFilter", "pending");
    setStorageScope({ id: "sB", first: false });
    expect(schedGet(s, "yosched:requestFilter")).toBeNull();
  });
});

describe("safeAppPath (the login's callbackUrl)", () => {
  it("keeps in-app paths, refuses everything else", () => {
    expect(safeAppPath("/acme/icu/staff?x=1#y")).toBe("/acme/icu/staff?x=1#y");
    for (const bad of [null, "", "https://example.com/", "//example.com/x", "/\\example.com", "javascript:alert(1)", "/a\u0000b"]) expect(safeAppPath(bad)).toBe("/");
  });
});

function files(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const p = path.join(dir, n);
    if (statSync(p).isDirectory()) return n === "__tests__" || n === "generated" ? [] : files(p);
    return /\.(ts|tsx)$/.test(n) && !/\.test\.tsx?$/.test(n) ? [p] : [];
  });
}

describe("source rules: no raw forms", () => {
  const SRC = path.resolve(__dirname, "../..");
  const all = files(SRC).map((f) => ({ f: path.relative(SRC, f), text: readFileSync(f, "utf8") }));
  const hits = (re: RegExp, except: string[] = []) => all.filter((x) => re.test(x.text) && !except.includes(x.f)).map((x) => x.f);
  it("browser storage only through sched-storage.ts", () => {
    expect(hits(/(localStorage|sessionStorage)\.(getItem|setItem|removeItem)\(/)).toEqual([]);
    expect(hits(/\?\.(getItem|setItem|removeItem)\(/, ["lib/sched-storage.ts"])).toEqual([]);
  });
  it("no raw in-app router pushes, schedule-page links or schedule-page redirects to /", () => {
    expect(hits(/router\.(push|replace)\(\s*["`]\//)).toEqual([]);
    expect(hits(/<Link[^>]*href=\{?["`]\/(settings|staff|users|requests|my-requests|equity|ask)\b/)).toEqual([]);
    expect(hits(/\bredirect\("\/"\)/)).toEqual([]);
  });
  it("signing in is a full page load into a checked path", () => {
    const login = readFileSync(path.join(SRC, "app/login/login-form.tsx"), "utf8");
    expect(login).toMatch(/window\.location\.assign\(`\$\{BASE_PATH\}\$\{safeAppPath\(callbackUrl\)\}`\)/);
    expect(login).not.toMatch(/router\.push/);
  });
});
