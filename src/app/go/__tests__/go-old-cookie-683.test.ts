import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #683: /go remembers the last schedule in a cookie. A cookie naming an address the schedule
// has since left leads to where that schedule is now (not to the picker, nor another schedule).

const st = vi.hoisted(() => ({ cookie: undefined as string | undefined, asked: [] as unknown[], now: null as string | null }));
vi.mock("next/navigation", () => ({ redirect: (u: string) => { throw new Error(`redirect:${u}`); } }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: (n: string) => (n === "yosched_last" && st.cookie !== undefined ? { value: st.cookie } : undefined) }) }));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async () => ({ error: null, loginId: "l1", isServerAdmin: false }) }));
vi.mock("@/lib/directory/logins", () => ({
  schedulesForLogin: async () => [{ companySlug: "acme-west", slug: "night", id: "s1" }, { companySlug: "acme-west", slug: "day", id: "s2" }],
}));
vi.mock("@/lib/directory/company-admin", () => ({ isAnyCompanyAdmin: async () => false }));
vi.mock("@/lib/directory/addresses", () => ({ currentAddress: async (...a: unknown[]) => { st.asked.push(a); return st.now; } }));
vi.mock("../../nav-header", () => ({ NavHeader: () => null }));

import Go from "../page";
const go = (to?: string) => Go({ searchParams: Promise.resolve(to ? { to } : {}) });

beforeEach(() => { st.cookie = undefined; st.asked = []; st.now = null; });

describe("card #683: /go and an old last-schedule cookie", () => {
  it("an old address in the cookie leads to the schedule's current address, with the page asked for", async () => {
    st.cookie = "acme/nights";
    st.now = "acme-west/night";
    await expect(go("/staff")).rejects.toThrow("redirect:/acme-west/night/staff");
    expect(st.asked).toEqual([["acme", "nights"]]);
  });
  it("a current address in the cookie still works", async () => {
    st.cookie = "acme-west/day";
    st.now = "acme-west/day";
    await expect(go()).rejects.toThrow("redirect:/acme-west/day/");
  });
  it("a cookie naming nothing: the picker (two schedules), never a guess", async () => {
    st.cookie = "gone/away";
    await expect(go()).rejects.toThrow("redirect:/schedules");
  });
  it("a malformed cookie is never looked up", async () => {
    st.cookie = "a/b/c";
    await expect(go()).rejects.toThrow("redirect:/schedules");
    expect(st.asked).toEqual([]);
  });
});
