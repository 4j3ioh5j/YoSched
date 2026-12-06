import { describe, it, expect } from "vitest";
import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { classifyAddress, RESERVED_SEGMENTS, isDirectoryPath, safeGoTarget, goDestination } from "@/lib/address";

// Card #612 S3a: /yosched/<company>/<schedule>/<path> names a schedule; everything else is a
// directory address (sign-in, account, the schedule picker) or an old, unprefixed address.

const ROOT = path.join(__dirname, "../../..");

describe("classifyAddress", () => {
  it("a prefixed path names company and schedule, and keeps the rest", () => {
    expect(classifyAddress("/main/main/settings")).toEqual({ kind: "schedule", company: "main", schedule: "main", rest: "/settings" });
    expect(classifyAddress("/acme/nights/api/settings/time-zone")).toEqual({ kind: "schedule", company: "acme", schedule: "nights", rest: "/api/settings/time-zone" });
    expect(classifyAddress("/main/main")).toEqual({ kind: "schedule", company: "main", schedule: "main", rest: "/" });
    expect(classifyAddress("/main/main/")).toEqual({ kind: "schedule", company: "main", schedule: "main", rest: "/" });
  });

  it("a reserved first segment is never taken as a company", () => {
    for (const p of ["/settings/x", "/api/settings", "/login/x", "/account/x", "/schedules/x", "/go/x", "/setup/restore", "/users/x", "/_next/data", "/fonts/a"]) {
      expect(classifyAddress(p).kind, p).not.toBe("schedule");
    }
  });

  it("directory addresses", () => {
    for (const p of ["/", "/login", "/privacy", "/robots.txt", "/sitemap.xml", "/account", "/schedules", "/go", "/setup/restore",
      "/api/auth/session", "/api/auth/csrf", "/api/auth/callback/credentials", "/api/auth/pre-check", "/api/auth/password", "/api/auth/totp", "/api/auth/trust-device",
      "/api/backup/initial", "/api/backup/directory", "/api/backup/directory/restore", "/api/dir/security-settings"]) {
      expect(classifyAddress(p).kind, p).toBe("directory");
      expect(isDirectoryPath(p), p).toBe(true);
    }
    // Prefix lookalikes are not directory addresses.
    for (const p of ["/api/authx", "/api/backup", "/api/backup/initialx", "/api/backup/restore", "/api/dirx", "/accounts", "/api/account/preferences"]) {
      expect(isDirectoryPath(p), p).toBe(false);
    }
  });

  it("old unprefixed schedule addresses: pages go through /go, APIs are not found", () => {
    expect(classifyAddress("/settings").kind).toBe("unprefixed-page");
    expect(classifyAddress("/staff").kind).toBe("unprefixed-page");
    expect(classifyAddress("/api/settings/time-zone").kind).toBe("unprefixed-api");
    expect(classifyAddress("/api/backup/restore").kind).toBe("unprefixed-api");
    expect(classifyAddress("/api/account/preferences").kind).toBe("unprefixed-api");
  });

  it("static files pass through", () => {
    for (const p of ["/next.svg", "/fonts/inter.woff2", "/favicon.ico"]) expect(classifyAddress(p).kind, p).toBe("asset");
  });

  it("slugs are lower-case letters, digits and hyphens", () => {
    expect(classifyAddress("/Main/main/x").kind).not.toBe("schedule");
    expect(classifyAddress("/main/ma_in/x").kind).not.toBe("schedule");
    expect(classifyAddress("/ma%20in/main/x").kind).not.toBe("schedule");
  });
});

describe("the reserved list covers every top-level name of the app", () => {
  it("every folder and route file of src/app, and every file of public/", () => {
    const app = path.join(ROOT, "src/app");
    const names = readdirSync(app).flatMap((n) => {
      // Card #733 slice 2: a dynamic folder ([company]) is not a name.
      if (statSync(path.join(app, n)).isDirectory()) return n.startsWith("__") || n.startsWith("[") ? [] : [n];
      if (n === "robots.ts") return ["robots.txt"];
      if (n === "sitemap.ts") return ["sitemap.xml"];
      if (n === "favicon.ico") return [n];
      return [];
    });
    const pub = readdirSync(path.join(ROOT, "public"));
    const missing = [...names, ...pub].filter((n) => !RESERVED_SEGMENTS.has(n));
    expect(missing).toEqual([]);
    for (const n of ["api", "_next", "go", "schedules", "login", "account", "setup"]) expect(RESERVED_SEGMENTS.has(n), n).toBe(true);
  });
});

describe("safeGoTarget (the /go?to= guard)", () => {
  it("keeps a plain schedule path with its query", () => {
    expect(safeGoTarget("/settings")).toBe("/settings");
    expect(safeGoTarget("/staff?tab=2")).toBe("/staff?tab=2");
  });
  it("anything else becomes the schedule home", () => {
    for (const t of [null, "", "settings", "//evil.example", "/\\evil.example", "https://evil.example/x", "/login", "/api/settings", "/main/main/settings", "/go?to=/x", "/schedules", "/\u0000x"]) {
      expect(safeGoTarget(t), String(t)).toBe("/");
    }
  });
});

describe("card #612 S3a: goDestination (/go)", () => {
  const A = { companySlug: "acme", slug: "icu" };
  const B = { companySlug: "acme", slug: "er" };
  const C = { companySlug: "beta", slug: "main" };
  it("no schedule → none", () => expect(goDestination("/", "acme/icu", [])).toEqual({ kind: "none" }));
  it("the remembered schedule, if the login may still open it, keeps the page asked for", () => {
    expect(goDestination("/staff", "acme/er", [A, B, C])).toEqual({ kind: "schedule", path: "/acme/er/staff" });
    expect(goDestination("/", "acme/er", [A, B])).toEqual({ kind: "schedule", path: "/acme/er/" });
  });
  it("a remembered schedule it can no longer open is ignored", () => {
    expect(goDestination("/", "beta/main", [A, B])).toEqual({ kind: "picker", path: "/schedules" });
    expect(goDestination("/staff", "beta/main", [A])).toEqual({ kind: "schedule", path: "/acme/icu/staff" });
  });
  it("exactly one → there; several → the picker, keeping the page", () => {
    expect(goDestination("/requests?x=1", undefined, [C])).toEqual({ kind: "schedule", path: "/beta/main/requests?x=1" });
    expect(goDestination("/requests?x=1", undefined, [A, C])).toEqual({ kind: "picker", path: "/schedules?to=%2Frequests%3Fx%3D1" });
  });
});
