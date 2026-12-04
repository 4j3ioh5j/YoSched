import { describe, it, expect, vi } from "vitest";
import type { NextRequest } from "next/server";

// Card #612 S2a r2 (Codex CRITICAL 3): taking user management away from the group of the last
// server administrator who can sign in is refused by the database; the route answers 409.

vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, session: { user: { id: "lme" } }, userId: "rme", groupLevel: 3, permissions: ["groups:edit"] }),
}));
vi.mock("@/lib/user-lifecycle", () => ({ assertUsersAdminSurvives: async () => {}, AdminGuardError: class extends Error {},
  // Card #670: the locked check is the real one in users-admin-race-670; here the write gets the mock client.
  writeWithUsersAdminCheck: async (_c: unknown, w: (tx: unknown) => unknown) => w((await import("@/lib/prisma")).prisma as never), ConcurrentChangeError: class extends Error {} }));
vi.mock("@/lib/prisma", () => ({
  prisma: {
    group: {
      findUnique: async () => ({ id: "g2", level: 2, isSystem: false, permissionsLocked: false }),
      update: async () => { throw Object.assign(new Error("no server administrator could sign in after this change"), { code: "P0612" }); },
    },
  },
}));

import { PUT } from "../route";

describe("editing a group's permissions", () => {
  it("answers 409 when the database refuses it for the last server administrator", async () => {
    const res = await PUT({ json: async () => ({ id: "g2", permissions: ["users:view"] }) } as unknown as NextRequest);
    expect(res.status).toBe(409);
    expect((await res.json()).error).toMatch(/server administrator/);
  });
});
