import { describe, it, expect, afterEach, vi } from "vitest";

// Card #753 slice G (PLAN T1): the public address is ONE install value, AUTH_URL in the server's settings file (the
// same line Auth.js reads for its redirects). It is parsed strictly and read on every call: anything the app cannot
// trust as an address is null, so nothing invents or guesses one.

afterEach(() => { vi.unstubAllEnvs(); });

describe("parsePublicAddress, slice G", () => {
  it("accepts an http or https origin, with or without one trailing slash", async () => {
    const { parsePublicAddress } = await import("@/lib/public-address");
    const want = { origin: "https://sched.example", siteUrl: "https://sched.example/yosched" };
    expect(parsePublicAddress("https://sched.example")).toEqual(want);
    expect(parsePublicAddress("https://sched.example/")).toEqual(want);
    expect(parsePublicAddress("  https://sched.example  ")).toEqual(want);
    expect(parsePublicAddress("http://sched.example:8080")).toEqual({ origin: "http://sched.example:8080", siteUrl: "http://sched.example:8080/yosched" });
  });

  it("refuses anything else: unset, empty, not a URL, another scheme, credentials, a query, a hash, any path (Auth.js would take it as its own route base)", async () => {
    const { parsePublicAddress } = await import("@/lib/public-address");
    for (const bad of [undefined, "", "   ", "sched.example", "ftp://sched.example", "javascript:alert(1)",
      "https://user-1@sched.example", "https://user-1:pw@sched.example", "https://sched.example/?a=1",
      "https://sched.example/#x", "https://sched.example/other", "https://sched.example/yosched", "https://sched.example/yosched/",
      "https://sched.example/yosched/x", "https://sched.example//"]) {
      expect(parsePublicAddress(bad), String(bad)).toBeNull();
    }
  });

  it("publicAddress() reads AUTH_URL at every call, so a restart with a new value needs no rebuild", async () => {
    const { publicAddress } = await import("@/lib/public-address");
    vi.stubEnv("AUTH_URL", "https://sched.example");
    expect(publicAddress()?.siteUrl).toBe("https://sched.example/yosched");
    vi.stubEnv("AUTH_URL", "https://other.example/");
    expect(publicAddress()?.siteUrl).toBe("https://other.example/yosched");
    vi.stubEnv("AUTH_URL", "");
    expect(publicAddress()).toBeNull();
  });
});
