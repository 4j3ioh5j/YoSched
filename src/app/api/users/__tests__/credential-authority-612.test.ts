import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";

// Card #612 S2, owner decision #87: only a server administrator manages sign-in details (create a
// login, set or generate a password, reset two-factor, change an email, grant server
// administration, read the sign-in history). A schedule's own administrators (users:edit) manage
// access only: attach an EXISTING login by email, detach, group, staff link.

const st = vi.hoisted(() => ({
  serverAdmin: false,
  row: null as null | Record<string, unknown>,
  logins: new Map<string, Record<string, unknown>>(),
  calls: [] as string[],
  created: [] as Record<string, unknown>[],
  updated: [] as Record<string, unknown>[],
}));

vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, session: { user: { id: "lme" } }, userId: "rme", loginId: "lme", isServerAdmin: st.serverAdmin, groupLevel: 3, permissions: ["users:view", "users:edit"] }),
}));
vi.mock("bcryptjs", () => ({ hash: async (p: string) => `h(${p})` }));
vi.mock("@/lib/user-lifecycle", () => ({ assertUsersAdminSurvives: async () => {}, AdminGuardError: class extends Error {}, unlinkLogin: async () => "none",
  // Card #670: the locked check is the real one in users-admin-race-670; here the write runs in the mock transaction.
  writeWithUsersAdminCheck: async (_c: unknown, w: (tx: unknown) => unknown) => (await import("@/lib/prisma")).prisma.$transaction(w as never), ConcurrentChangeError: class extends Error {} }));
vi.mock("@/lib/directory/logins", () => {
  const rec = (name: string) => async (...a: unknown[]) => { st.calls.push(name); return name === "createLogin" ? { id: "lnew", ...(a[0] as object) } : undefined; };
  return {
    findLoginByEmail: async (email: string) => [...st.logins.values()].find((l) => l.email === email) ?? null,
    getLogin: async (id: string) => st.logins.get(id) ?? null,
    getLogins: async () => st.logins,
    loginReach: async () => [],
    recentLoginLogs: async () => { st.calls.push("recentLoginLogs"); return []; },
    createLogin: rec("createLogin"), deleteLogin: rec("deleteLogin"), adminSetEmail: rec("adminSetEmail"),
    adminSetPassword: rec("adminSetPassword"), adminResetTotp: rec("adminResetTotp"), setServerAdmin: rec("setServerAdmin"), adminUpdateLogin: rec("adminUpdateLogin"),
    ServerAdminGuardError: class extends Error {},
  };
});
vi.mock("@/lib/prisma", () => {
  const user = {
    findUnique: async () => st.row,
    create: async (a: { data: Record<string, unknown> }) => { st.created.push(a.data); return { id: "rnew", loginId: null, ...a.data }; },
    update: async (a: { data: Record<string, unknown> }) => { st.updated.push(a.data); return { ...st.row, ...a.data }; },
  };
  const group = { findUnique: async () => ({ id: "g1", level: 1 }) };
  return { prisma: { user, group, staff: { findUnique: async () => null }, $transaction: async (fn: (tx: unknown) => unknown) => fn({ user, staff: { findUnique: async () => null } }) } };
});

import { POST as usersPOST, PUT as usersPUT } from "../route";
import { POST as genPOST } from "../generate-password/route";
import { POST as resetTotpPOST } from "../reset-totp/route";
import { POST as resetPOST } from "../reset/route";
import { GET as logsGET } from "../../login-logs/route";

const req = (body: unknown) => ({ json: async () => body }) as unknown as NextRequest;
const CREDENTIAL_CALLS = ["createLogin", "adminUpdateLogin", "adminSetEmail", "adminSetPassword", "adminResetTotp", "setServerAdmin", "recentLoginLogs"];

beforeEach(() => {
  st.serverAdmin = false;
  st.row = { id: "r1", loginId: "l1", staffId: "s1", group: { level: 1 } };
  st.logins = new Map([["l1", { id: "l1", email: "user-1@example.com", passwordHash: "h", totpEnabled: true, mustChangePassword: false, isServerAdmin: false }]]);
  st.calls = []; st.created = []; st.updated = [];
});

describe("a schedule administrator who is not a server administrator", () => {
  it.each([
    ["create a login with a password", () => usersPOST(req({ email: "user-3@example.com", name: "New", password: "Aa1!aaaaaaaaaa" }))],
    ["set a password", () => usersPUT(req({ id: "r1", password: "Aa1!aaaaaaaaaa" }))],
    ["change a login's email", () => usersPUT(req({ id: "r1", email: "user-4@example.com" }))],
    ["grant server administration", () => usersPUT(req({ id: "r1", isServerAdmin: true }))],
    ["generate a password", () => genPOST(req({ id: "r1" }))],
    ["reset two-factor sign-in", () => resetTotpPOST(req({ userId: "r1" }))],
    ["read the sign-in history", () => logsGET()],
  ])("can't %s (403, nothing written)", async (_what, call) => {
    const r = await (call as () => Promise<Response>)();
    expect(r.status).toBe(403);
    expect(st.calls.filter((c) => CREDENTIAL_CALLS.includes(c))).toEqual([]);
    expect(st.created).toEqual([]);
    expect(st.updated).toEqual([]);
  });

  it("can give an EXISTING login access by its email, without touching its sign-in details", async () => {
    st.logins.set("l2", { id: "l2", email: "user-2@example.com", passwordHash: "h2", isServerAdmin: false });
    const r = await usersPOST(req({ email: "user-2@example.com", name: "Two" }));
    expect(r.status).toBe(200);
    expect(st.created).toEqual([expect.objectContaining({ loginId: "l2", name: "Two" })]);
    expect(st.calls).toEqual([]);
  });

  it("is refused for an unknown email: only a server administrator creates a login", async () => {
    const r = await usersPOST(req({ email: "user-5@example.com", name: "Nobody" }));
    expect(r.status).toBe(400);
    expect((await r.json()).error).toMatch(/server administrator must create/);
    expect(st.created).toEqual([]);
  });

  it("can attach an existing login to a shell row by email", async () => {
    st.row = { id: "r9", loginId: null, staffId: "s9", group: { level: 1 } };
    st.logins.set("l2", { id: "l2", email: "user-2@example.com", passwordHash: "h2" });
    const r = await usersPUT(req({ id: "r9", email: "user-2@example.com" }));
    expect(r.status).toBe(200);
    expect(st.updated).toEqual([expect.objectContaining({ loginId: "l2" })]);
    expect(st.calls).toEqual([]);
  });

  it("Reset detaches the row from its login and leaves the login alone", async () => {
    const r = await resetPOST(req({ id: "r1" }));
    expect(r.status).toBe(200);
    expect(st.updated).toEqual([{ isActive: false, loginId: null }]);
    expect(st.calls).toEqual([]);
  });
});

describe("a server administrator", () => {
  beforeEach(() => { st.serverAdmin = true; });

  it("creates a login with a password, then gives it access", async () => {
    const r = await usersPOST(req({ email: "user-3@example.com", name: "New", password: "Aa1!aaaaaaaaaa" }));
    expect(r.status).toBe(200);
    expect(st.calls).toEqual(["createLogin"]);
    expect(st.created).toEqual([expect.objectContaining({ loginId: "lnew" })]);
  });

  it("sets a password, generates one, resets two-factor, grants server administration", async () => {
    expect((await usersPUT(req({ id: "r1", password: "Aa1!aaaaaaaaaa" }))).status).toBe(200);
    expect((await genPOST(req({ id: "r1" }))).status).toBe(200);
    expect((await resetTotpPOST(req({ userId: "r1" }))).status).toBe(200);
    expect((await usersPUT(req({ id: "r1", isServerAdmin: true }))).status).toBe(200);
    expect(st.calls).toEqual(["adminUpdateLogin", "adminSetPassword", "adminResetTotp", "adminUpdateLogin"]);
  });

  it("reads the sign-in history", async () => {
    expect((await logsGET()).status).toBe(200);
  });
});
