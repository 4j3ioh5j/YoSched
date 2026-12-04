import { describe, it, expect, vi, beforeEach } from "vitest";

// getSession reads the session token (auth) and then the DB; both are mocked so the gate
// can be tested without a database. next/navigation's redirect throws, like the real one.
const state = vi.hoisted(() => ({
  session: null as null | { user: { id: string; mustChangePassword?: boolean } },
  dbUser: null as null | Record<string, unknown>,
}));
vi.mock("../auth", () => ({ auth: async () => state.session }));
vi.mock("../prisma", () => ({ prisma: { user: { findUnique: async () => state.dbUser }, schedulingPreferences: { findFirst: async () => { throw new Error("card #612 S3a: the policy is read from the directory"); } } } }));
vi.mock("../directory/server-settings", () => ({ getServerSettings: async () => ({ requireTotp: false, deviceTrustDays: 30 }) }));
vi.mock("../auth-epoch", () => ({ getEpoch: async () => "E1" })); // card #319
// Card #612 S2: sign-in state (session version, forced change, two-factor) is the directory
// login's; access (active, group) is the schedule's users row. Both read the same test row.
vi.mock("../directory/logins", () => ({ getLogin: async () => state.dbUser && { id: "u1", isServerAdmin: false, ...state.dbUser } }));
vi.mock("next/navigation", () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error("NEXT_REDIRECT"), { url });
  },
}));

import { getSession, getPageSession } from "../auth-guard";

const group = { permissions: ["users:view", "users:edit", "schedule:view"], level: 100, name: "Admin" };

beforeEach(() => {
  state.session = { user: { id: "u1", sv: 0, ep: "E1" } as { id: string } };
  state.dbUser = { isActive: true, staffId: null, mustChangePassword: false, sessionVersion: 0, totpEnabled: false, group };
});

describe("getSession forced-password-change gate (DB-authoritative)", () => {
  it("no pending change → ok", async () => {
    const r = await getSession("users:view");
    expect(r.error).toBeNull();
  });

  it("pending in the DB → JSON 403 with mustChangePassword, even when the token says false (stale JWT)", async () => {
    state.session = { user: { id: "u1", sv: 0, ep: "E1", mustChangePassword: false } as { id: string } };
    state.dbUser = { ...state.dbUser, mustChangePassword: true };
    const r = await getSession("users:view");
    expect(r.error?.status).toBe(403);
    expect(r.mustChangePassword).toBe(true);
    expect(await r.error!.json()).toMatchObject({ mustChangePassword: true });
  });

  it("pending → blocked even with no permission required", async () => {
    state.dbUser = { ...state.dbUser, mustChangePassword: true };
    expect((await getSession()).error?.status).toBe(403);
  });

  it("allowPendingPasswordChange lets the change itself through", async () => {
    state.dbUser = { ...state.dbUser, mustChangePassword: true };
    const r = await getSession(undefined, { allowPendingPasswordChange: true });
    expect(r.error).toBeNull();
  });

  it("the exemption does not bypass permission checks", async () => {
    state.dbUser = { ...state.dbUser, mustChangePassword: true, group: { ...group, permissions: [] } };
    const r = await getSession("users:edit", { allowPendingPasswordChange: true });
    expect(r.error?.status).toBe(403);
    expect(r.mustChangePassword).toBeUndefined();
  });

  it("a token flag alone (DB false) does not block APIs", async () => {
    state.session = { user: { id: "u1", sv: 0, ep: "E1", mustChangePassword: true } as { id: string } };
    expect((await getSession("users:view")).error).toBeNull();
  });

  it("inactive or signed-out still 401 before the gate", async () => {
    state.dbUser = { ...state.dbUser, isActive: false, mustChangePassword: true };
    expect((await getSession()).error?.status).toBe(401);
    state.session = null;
    expect((await getSession()).error?.status).toBe(401);
  });
});

describe("getPageSession", () => {
  it("pending in the DB → redirect to /account?mustChange=1", async () => {
    state.dbUser = { ...state.dbUser, mustChangePassword: true };
    await expect(getPageSession("users:view")).rejects.toMatchObject({ url: "/account?mustChange=1" });
  });
  it("other errors are returned unchanged for the page to handle", async () => {
    state.dbUser = { ...state.dbUser, group: { ...group, permissions: [] } };
    const r = await getPageSession("users:view");
    expect(r.error?.status).toBe(403);
  });
  it("ok passes through", async () => {
    expect((await getPageSession("users:view")).error).toBeNull();
  });
});
