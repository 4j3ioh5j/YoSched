import { describe, it, expect, afterEach, vi } from "vitest";
import { NextRequest } from "next/server";

// Card #753 slice G (code review of the G plan, r1): AUTH_URL is read by Auth.js too, and Auth.js takes any path in it
// as its own route base. Every form parsePublicAddress accepts must leave sign-in working: each one is run through the
// installed next-auth here (its providers endpoint answers 200), and the refused /yosched form is shown to break it.

afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); });

async function providersStatus(authUrl: string): Promise<number> {
  vi.stubEnv("AUTH_URL", authUrl);
  vi.stubEnv("AUTH_SECRET", "a-test-secret-for-753g-only-0123456789");
  vi.resetModules();
  const { default: NextAuth } = await import("next-auth");
  const { authConfig } = await import("@/lib/auth.config");
  const { handlers } = NextAuth({ ...authConfig, providers: [] });
  // What the route handler receives: Next has already stripped the app's basePath.
  const res = await handlers.GET(new NextRequest("http://localhost:3000/api/auth/providers"));
  return res.status;
}

describe("every public address the app accepts keeps sign-in working, slice G", () => {
  it("the accepted forms answer 200 on the sign-in routes", async () => {
    const { parsePublicAddress } = await import("@/lib/public-address");
    for (const v of ["https://sched.example", "https://sched.example/", "http://sched.example:8080"]) {
      expect(parsePublicAddress(v), v).not.toBeNull();
      expect(await providersStatus(v), v).toBe(200);
    }
  }, 60_000);

  it("a path in AUTH_URL breaks sign-in, which is why the app refuses it", async () => {
    const { parsePublicAddress } = await import("@/lib/public-address");
    for (const v of ["https://sched.example/yosched", "https://sched.example/yosched/"]) {
      expect(parsePublicAddress(v), v).toBeNull();
      expect(await providersStatus(v), v).not.toBe(200);
    }
  }, 60_000);
});
