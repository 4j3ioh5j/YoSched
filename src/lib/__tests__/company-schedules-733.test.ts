import { beforeEach, describe, expect, it, vi } from "vitest";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import { classifyAddress, isDirectoryPath, safeGoTarget, SCHEDULE_ONLY_RESERVED } from "@/lib/address";
import { checkScheduleInput } from "@/lib/directory/schedule-input";
import { validateDirectoryMeta } from "@/lib/backup/directory-meta";
import type { DirectoryPayload } from "@/lib/backup/directory";
import { resolveCompanyList } from "@/lib/directory/company-list";

// Card #733 slice 2: /<company>/schedules lists a company's schedules; "schedules" is never a
// schedule's web address; a backup is refused only for a reserved address in use (live), never for
// an old (retired) one, which keeps forwarding old links.

const lookups = vi.hoisted(() => ({ company: {} as Record<string, string>, calls: [] as string[] }));
vi.mock("@/lib/directory/addresses", () => ({
  companyIdByAddress: async (slug: string) => { lookups.calls.push(slug); return lookups.company[slug] ?? null; },
  scheduleIdByAddress: async () => null,
}));
const h = vi.hoisted(() => ({ session: null as null | { user: Record<string, unknown> } }));
vi.mock("next-auth", () => ({
  default: () => ({ auth: (fn: (r: unknown) => unknown) => (req: { auth?: unknown }) => { req.auth = h.session; return fn(req); } }),
}));

import middleware from "@/middleware";

const ROOT = path.resolve(__dirname, "../../..");

beforeEach(() => { lookups.company = {}; lookups.calls = []; h.session = { user: { id: "login1" } }; });

describe("card #733 slice 2: /<company>/schedules is a page with no schedule", () => {
  it("exactly /<company>/schedules is a directory page", () => {
    for (const p of ["/acme/schedules", "/example-health/schedules"]) {
      expect(classifyAddress(p).kind, p).toBe("directory");
      expect(isDirectoryPath(p), p).toBe(true);
    }
  });
  it("deeper paths stay schedule addresses (an old schedule address \"schedules\" keeps forwarding)", () => {
    expect(classifyAddress("/acme/schedules/staff")).toEqual({ kind: "schedule", company: "acme", schedule: "schedules", rest: "/staff" });
    expect(classifyAddress("/acme/schedules/")).toEqual({ kind: "schedule", company: "acme", schedule: "schedules", rest: "/" });
  });
  it("a reserved first segment or a bad slug is not a company's list", () => {
    expect(classifyAddress("/admin/schedules").kind).toBe("directory"); // the Admin area (/admin/<company>)
    expect(classifyAddress("/login/schedules").kind).toBe("unprefixed-page");
    expect(classifyAddress("/api/schedules").kind).toBe("unprefixed-api");
    expect(classifyAddress("/Acme/schedules").kind).toBe("unprefixed-page");
    for (const p of ["/login/schedules", "/api/schedules", "/Acme/schedules", "/acme/schedulesx"]) expect(isDirectoryPath(p), p).toBe(false);
  });
  it("/go never sends a browser into a company's list", () => {
    expect(safeGoTarget("/acme/schedules")).toBe("/");
  });
  it("the only page under the dynamic top-level folder is schedules", () => {
    const dir = path.join(ROOT, "src/app/[company]");
    expect(readdirSync(dir).filter((n) => !n.startsWith("__")).sort()).toEqual(["schedules"]);
    expect(readdirSync(path.join(dir, "schedules")).filter((n) => !n.startsWith("__")).sort()).toEqual(["page.tsx"]);
  });
  it("the page refuses a request that came through a schedule address (rewritten to /<x>/schedules)", () => {
    const src = readFileSync(path.join(ROOT, "src/app/[company]/schedules/page.tsx"), "utf8");
    expect(src).toMatch(/SCHEDULE_HEADER/);
    expect(src.indexOf("SCHEDULE_HEADER")).toBeLessThan(src.indexOf("getDirectorySession()"));
  });
});

type Mw = (req: NextRequest) => Promise<Response> | Response;
const run = async (url: string, headers: Record<string, string> = {}) =>
  (middleware as unknown as Mw)(new NextRequest(new URL(url, "http://localhost"), { headers, nextConfig: { basePath: "/yosched" } }));

describe("card #733 slice 2: the middleware", () => {
  it("signed in: no rewrite, no schedule header (a client's is stripped), no last-schedule cookie", async () => {
    const res = await run("/yosched/acme/schedules", { "x-yosched-schedule": "acme/main" });
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(res.headers.get("x-middleware-request-x-yosched-schedule")).toBeNull();
    expect(res.headers.get("x-middleware-next")).toBe("1");
    expect(res.headers.get("set-cookie") ?? "").not.toMatch(/yosched_last/);
  });
  it("signed out: to sign-in, coming back to the list", async () => {
    h.session = null;
    const res = await run("/yosched/acme/schedules");
    expect(res.status).toBe(307);
    const to = new URL(res.headers.get("location")!);
    expect(to.pathname).toBe("/yosched/login");
    expect(to.searchParams.get("callbackUrl")).toBe("/acme/schedules");
  });
});

const co = (id: string, slug: string, name: string) => ({ id, slug, name });
const sc = (id: string, companyId: string, slug: string, name: string) => ({ id, companyId, slug, name });
const COMPANIES = [co("c1", "acme", "Acme"), co("c2", "other", "Other Co")];
const SCHEDULES = [sc("s1", "c1", "icu", "ICU"), sc("s2", "c1", "er", "ER"), sc("s3", "c2", "desk", "Desk")];

describe("card #733 slice 2: who sees a company's list", () => {
  it("a member sees only the schedules they can open, with no Manage links", async () => {
    const t = await resolveCompanyList({ companies: COMPANIES, managed: new Set(), open: [SCHEDULES[0]], schedules: SCHEDULES }, "acme");
    expect(t).toEqual({ kind: "found", company: COMPANIES[0], manages: false, rows: [{ id: "s1", slug: "icu", name: "ICU", open: true }] });
  });
  it("a company administrator sees every schedule of it, also ones they can't open", async () => {
    const t = await resolveCompanyList({ companies: COMPANIES, managed: new Set(["c1"]), open: [SCHEDULES[0]], schedules: SCHEDULES }, "acme");
    expect(t).toEqual({ kind: "found", company: COMPANIES[0], manages: true, rows: [
      { id: "s2", slug: "er", name: "ER", open: false }, { id: "s1", slug: "icu", name: "ICU", open: true }] });
  });
  it("a server administrator with no schedule of their own sees them all", async () => {
    const t = await resolveCompanyList({ companies: COMPANIES, managed: new Set(["c1", "c2"]), open: [], schedules: SCHEDULES }, "other");
    expect(t).toEqual({ kind: "found", company: COMPANIES[1], manages: true, rows: [{ id: "s3", slug: "desk", name: "Desk", open: false }] });
  });
  it("someone with no access, or an unknown or deleted company: not found (the same answer)", async () => {
    const v = { companies: COMPANIES, managed: new Set<string>(), open: [SCHEDULES[0]], schedules: SCHEDULES };
    expect(await resolveCompanyList(v, "other")).toEqual({ kind: "notFound" });
    expect(await resolveCompanyList(v, "gone")).toEqual({ kind: "notFound" });
  });
  it("an old address forwards, only for a company the login can see", async () => {
    lookups.company = { "acme-old": "c1", "other-old": "c2" };
    const v = { companies: COMPANIES, managed: new Set<string>(), open: [SCHEDULES[0]], schedules: SCHEDULES };
    expect(await resolveCompanyList(v, "acme-old")).toEqual({ kind: "redirect", to: "/acme/schedules" });
    expect(await resolveCompanyList(v, "other-old")).toEqual({ kind: "notFound" });
  });
  it("a reserved or malformed address: not found without a lookup", async () => {
    const v = { companies: COMPANIES, managed: new Set(["c1"]), open: [], schedules: SCHEDULES };
    for (const p of ["admin", "schedules", "Bad_Slug", ""]) expect(await resolveCompanyList(v, p), p).toEqual({ kind: "notFound" });
    expect(lookups.calls).toEqual([]);
  });
});

describe("card #733 slice 2: \"schedules\" is never a schedule's address", () => {
  it("making, copying, importing or renaming a schedule refuses it", () => {
    expect(SCHEDULE_ONLY_RESERVED.has("schedules")).toBe(true);
    expect(checkScheduleInput({ name: "Example", slug: "schedules" })).toEqual({ error: "\"schedules\" is reserved. Choose another address." });
  });
});

const payload = (o: { co?: string; coRetired?: string[]; sc?: string; scRetired?: string[] }): DirectoryPayload => ({
  format: 6,
  directory: {
    companies: [{ id: "c1", slug: o.co ?? "acme", name: "Example", deletedAt: null }],
    schedules: [{ id: "s1", companyId: "c1", slug: o.sc ?? "icu", name: "ICU", schemaName: "s_s1", deletedAt: null, deletedWithCompany: false }],
    companyAddresses: [{ slug: o.co ?? "acme", companyId: "c1", live: true }, ...(o.coRetired ?? []).map((slug) => ({ slug, companyId: "c1", live: false }))],
    scheduleAddresses: [{ companyId: "c1", slug: o.sc ?? "icu", scheduleId: "s1", live: true }, ...(o.scRetired ?? []).map((slug) => ({ companyId: "c1", slug, scheduleId: "s1", live: false }))],
  },
} as unknown as DirectoryPayload);

describe("card #733 slice 2: a backup with a reserved address", () => {
  it("a company or schedule USING a reserved address is refused, and the message says what works", () => {
    for (const slug of ["admin", "server"]) expect(() => validateDirectoryMeta(payload({ co: slug })), slug).toThrow(/Rename that company on the old server/);
    expect(() => validateDirectoryMeta(payload({ sc: "schedules" }))).toThrow(/reserved by YoSched \(schedules\)\. Rename that schedule on the old server/);
  });
  it("an OLD (retired) reserved address is kept: it still forwards old links", () => {
    expect(() => validateDirectoryMeta(payload({ coRetired: ["admin", "server"] }))).not.toThrow();
    expect(() => validateDirectoryMeta(payload({ scRetired: ["schedules"] }))).not.toThrow();
  });
  it("a schedule \"admin\" from before the Admin area is still fine (/<company>/admin is a schedule address)", () => {
    expect(() => validateDirectoryMeta(payload({ sc: "admin" }))).not.toThrow();
  });
});
