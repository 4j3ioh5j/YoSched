import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #683: a PAGE under an old address forwards (one hop) to where its schedule is now, with the
// rest of the path and the query; an address that names nothing, or a request that is not a page
// (no rest header: an API call or a POST), is still not found.

const st = vi.hoisted(() => ({ hdr: {} as Record<string, string>, asked: [] as unknown[], to: null as string | null, moved: null as string | null, outside: false }));
vi.mock("next/navigation", () => ({
  redirect: (u: string) => { throw new Error(`redirect:${u}`); },
  notFound: () => { throw new Error("NEXT_NOT_FOUND"); },
}));
vi.mock("next/headers", () => ({ headers: async () => { if (st.outside) throw new Error("outside a request"); return new Headers(st.hdr); } }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "l1", sv: 1, ep: "E1" } }) }));
vi.mock("@/lib/auth-epoch", () => ({ getEpoch: async () => "E1" }));
vi.mock("@/lib/directory/server-settings", () => ({ getServerSettings: async () => ({ requireTotp: false, deviceTrustDays: 30 }) }));
vi.mock("@/lib/directory/logins", () => ({ getLogin: async () => ({ id: "l1", sessionVersion: 1, isServerAdmin: false, mustChangePassword: false, totpEnabled: false }) }));
vi.mock("@/lib/directory/addresses", () => ({
  movedForwardTarget: async () => st.moved,
  forwardTarget: async (...a: unknown[]) => { st.asked.push(a); return st.to; },
}));
vi.mock("@/lib/prisma", async () => {
  const { NoScheduleError } = await import("@/lib/schedule-context");
  return { prisma: { user: { findUnique: async () => { throw new NoScheduleError("This schedule was not found"); } } } };
});

import { getPageSession } from "@/lib/auth-guard";

beforeEach(() => { st.hdr = {}; st.asked = []; st.to = null; st.moved = null; st.outside = false; });

describe("card #683: getPageSession forwards an old address", () => {
  it("a page at an old address redirects to the current one", async () => {
    st.hdr = { "x-yosched-schedule": "acme/nights", "x-yosched-rest": "/staff?m=2026-12" };
    st.to = "/acme-west/night-shift/staff?m=2026-12";
    await expect(getPageSession("schedule:view")).rejects.toThrow("redirect:/acme-west/night-shift/staff?m=2026-12");
    expect(st.asked).toEqual([["acme", "nights", "/staff?m=2026-12"]]);
  });
  it("card #613 3c: a company switched to another server forwards there first, before any old-address lookup", async () => {
    st.hdr = { "x-yosched-schedule": "acme/nights", "x-yosched-rest": "/staff?m=2026-12" };
    st.moved = "https://south.example.com/yosched/neo/nights/staff?m=2026-12";
    st.to = "/acme-west/night-shift/staff?m=2026-12";
    await expect(getPageSession("schedule:view")).rejects.toThrow(`redirect:${st.moved}`);
    expect(st.asked).toEqual([]);
  });
  it("an address that names nothing (or is already current) is not found", async () => {
    st.hdr = { "x-yosched-schedule": "acme/nights", "x-yosched-rest": "/" };
    await expect(getPageSession("schedule:view")).rejects.toThrow("NEXT_NOT_FOUND");
  });
  it("no rest header (an API call, a POST): never looked up, not found", async () => {
    st.hdr = { "x-yosched-schedule": "acme/nights" };
    await expect(getPageSession("schedule:view")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(st.asked).toEqual([]);
  });
  it("a malformed schedule header, or outside a request: not found", async () => {
    st.hdr = { "x-yosched-schedule": "acme/nights/extra", "x-yosched-rest": "/" };
    await expect(getPageSession("schedule:view")).rejects.toThrow("NEXT_NOT_FOUND");
    st.outside = true;
    await expect(getPageSession("schedule:view")).rejects.toThrow("NEXT_NOT_FOUND");
    expect(st.asked).toEqual([]);
  });
});
