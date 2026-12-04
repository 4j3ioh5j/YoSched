import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";

// Card #612 S3a: sign-in, the account, the logins backup and the server security settings name
// no schedule. They run with no schedule at all: here the test default schedule is off, two
// schedules are ready, and any touch of a schedule's database throws.

const st = vi.hoisted(() => ({ captured: null as null | { providers: { authorize: (c: unknown) => Promise<unknown> }[] }, active: true }));
vi.mock("@/lib/prisma", () => ({
  prisma: new Proxy({}, { get: (_t, p) => { if (p === "then") return undefined; throw new Error(`a schedule's database was touched: prisma.${String(p)}`); } }),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "l1", sv: 2, ep: "E1", secondFactor: "totp" } }) }));
vi.mock("@/lib/auth-epoch", () => ({ getEpoch: async () => "E1" }));
vi.mock("@/lib/directory/server-settings", () => ({ getServerSettings: async () => ({ requireTotp: false, deviceTrustDays: 30 }) }));
vi.mock("@/lib/directory/logins", () => ({
  getLogin: async () => ({ id: "l1", email: "user-1@example.com", name: "One", sessionVersion: 2, isServerAdmin: true, mustChangePassword: false, totpEnabled: true, passwordHash: "h", lockedUntil: null }),
  findLoginByEmail: async () => ({ id: "l1", email: "user-1@example.com", name: "One", sessionVersion: 2, isServerAdmin: true, mustChangePassword: false, totpEnabled: false, totpSecret: null, passwordHash: "h", lockedUntil: null }),
  loginActiveAnywhere: async () => st.active,
  recordFailedAttempt: async () => ({ attempts: 1, locked: false }),
  clearFailedAttempts: async () => {},
}));
vi.mock("bcryptjs", () => ({ compare: async () => true }));
vi.mock("@/lib/rate-limit", () => ({ checkRateLimit: () => ({ allowed: true }) }));
vi.mock("@/lib/login-log", () => ({ logLogin: async () => {} }));
vi.mock("next-auth/providers/credentials", () => ({ default: (c: unknown) => c }));
vi.mock("next-auth", () => ({ default: (cfg: typeof st.captured) => { st.captured = cfg; return { handlers: {}, auth: async () => null, signIn: async () => {}, signOut: async () => {} }; } }));

import { setScheduleLoaderForTests } from "@/lib/directory/schedules";
import { setDefaultScheduleForTests } from "@/lib/schedule-context";
import { getDirectorySession } from "@/lib/auth-guard";
import { authConfig } from "@/lib/auth.config";

const two = [
  { id: "sa0000000000000000000000", companyId: "c", companySlug: "main", slug: "a", name: "A", schemaName: "public", status: "ready" as const },
  { id: "sb0000000000000000000000", companyId: "c", companySlug: "main", slug: "b", name: "B", schemaName: "s_b", status: "ready" as const },
];
beforeEach(() => { setDefaultScheduleForTests(null); setScheduleLoaderForTests(async () => two); st.active = true; });
afterAll(() => {
  setScheduleLoaderForTests(async () => [{ ...two[0], id: "smain0000000000000000000", slug: "main" }]);
  setDefaultScheduleForTests({ id: "smain0000000000000000000", schemaName: "public" });
});

describe("card #612 S3a: directory sessions name no schedule", () => {
  it("getDirectorySession works with two ready schedules, no address, and no schedule database", async () => {
    const r = await getDirectorySession();
    expect(r.error).toBeNull();
    expect(r).toMatchObject({ loginId: "l1", isServerAdmin: true, actor: { loginId: "l1", sv: 2, ep: "E1" } });
  });

  it("sign-in reads no schedule, and the token carries login claims only (no group, no permissions)", async () => {
    await import("@/lib/auth");
    vi.resetModules(); // the mock above replaced @/lib/auth for the guard; load the real one
    vi.doUnmock("@/lib/auth");
    await import("@/lib/auth");
    const authorize = st.captured!.providers[0].authorize;
    const user = await authorize({ email: "user-1@example.com", password: "pw" }) as Record<string, unknown>;
    expect(user).toMatchObject({ id: "l1", email: "user-1@example.com", name: "One" });
    for (const k of ["groupId", "groupName", "groupLevel", "permissions"]) expect(user, k).not.toHaveProperty(k);
    st.active = false; // no active users row in any ready schedule
    expect(await authorize({ email: "user-1@example.com", password: "pw" })).toBeNull();
  });

  it("the session callbacks don't copy group or permissions", () => {
    const token = authConfig.callbacks!.jwt!({ token: {}, user: { id: "l1", groupName: "Admin", permissions: ["users:edit"] } } as never) as Record<string, unknown>;
    for (const k of ["groupId", "groupName", "groupLevel", "permissions"]) expect(token, k).not.toHaveProperty(k);
  });
});

describe("card #612 S3a: directory routes (source)", () => {
  const ROOT = path.resolve(__dirname, "../../..");
  const ROUTES: Record<string, RegExp> = {
    "src/app/api/auth/[...nextauth]/route.ts": /dirHandlers\(/,
    "src/app/api/auth/pre-check/route.ts": /dirRoute\(/,
    "src/app/api/auth/password/route.ts": /dirRoute\(/,
    "src/app/api/auth/totp/route.ts": /dirRoute\(/,
    "src/app/api/auth/trust-device/route.ts": /dirRoute\(/,
    "src/app/api/backup/directory/route.ts": /dirRoute\(/,
    "src/app/api/backup/directory/restore/route.ts": /exclusiveRoute\(/,
  };
  it("each runs on the directory gate, never a schedule's, and never reads a schedule's database or session", () => {
    for (const [f, wrapper] of Object.entries(ROUTES)) {
      const src = readFileSync(path.join(ROOT, f), "utf8");
      expect(src, f).toMatch(wrapper);
      expect(src, f).not.toMatch(/\bgated\(|gatedHandlers\(/);
      expect(src, f).not.toMatch(/from "@\/lib\/prisma"/);
      expect(src, f).not.toMatch(/\bgetSession\(/);
    }
  });
});
