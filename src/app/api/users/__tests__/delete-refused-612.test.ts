import { describe, it, expect, beforeEach, vi } from "vitest";
import type { NextRequest } from "next/server";

// Card #612 S2a r2 (Codex CRITICAL 2): a deletion the database refuses (it would leave no server
// administrator who can sign in) must change nothing. The user's private saved views and
// questions are removed in the same transaction as the row, so a refusal keeps them.

const st = vi.hoisted(() => ({ committed: [] as string[], refuse: true }));

vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, session: { user: { id: "lme" } }, userId: "rme", loginId: "lme", isServerAdmin: false, groupLevel: 3, permissions: ["users:view", "users:edit"] }),
}));
vi.mock("@/lib/user-lifecycle", () => ({ assertUsersAdminSurvives: async () => {}, AdminGuardError: class extends Error {}, unlinkLogin: async () => "none",
  // Card #670: the locked check is the real one in users-admin-race-670; here the write runs in the mock transaction.
  writeWithUsersAdminCheck: async (_c: unknown, w: (tx: unknown) => unknown) => (await import("@/lib/prisma")).prisma.$transaction(w as never), ConcurrentChangeError: class extends Error {} }));
vi.mock("@/lib/directory/logins", () => ({
  findLoginByEmail: async () => null, getLogin: async () => null, getLogins: async () => new Map(), loginReach: async () => [],
  createLogin: async () => undefined, deleteLogin: async () => undefined, adminSetEmail: async () => undefined,
  adminSetPassword: async () => undefined, setServerAdmin: async () => undefined, adminUpdateLogin: async () => undefined, ServerAdminGuardError: class extends Error {},
  isServerAdminGuardViolation: (e: unknown) => (e as { code?: string })?.code === "P0612",
  SERVER_ADMIN_GUARD: "This change would leave no server administrator who can sign in.",
}));
vi.mock("@/lib/prisma", () => {
  // Writes made inside $transaction are kept only when it commits; others commit at once.
  const client = (log: string[]) => ({
    user: {
      findUnique: async () => ({ staffId: null, loginId: "ladmin", group: { level: 3 } }),
      delete: async () => { if (st.refuse) throw Object.assign(new Error("no server administrator could sign in after this change"), { code: "P0612" }); log.push("user.delete"); return {}; },
    },
    savedGraphView: { deleteMany: async () => { log.push("savedGraphView.deleteMany"); return { count: 1 }; } },
    savedQuestion: { deleteMany: async () => { log.push("savedQuestion.deleteMany"); return { count: 1 }; } },
  });
  const prisma = {
    ...client(st.committed),
    $transaction: async (fn: (tx: unknown) => unknown) => {
      const pending: string[] = [];
      const out = await fn(client(pending));
      st.committed.push(...pending);
      return out;
    },
  };
  return { prisma };
});

import { DELETE as usersDELETE } from "../route";

const del = (id: string) => ({ nextUrl: new URL(`http://x/api/users?id=${id}`), url: `http://x/api/users?id=${id}`, json: async () => ({ id }) }) as unknown as NextRequest;

beforeEach(() => { st.committed.length = 0; st.refuse = true; });

describe("deleting a user the server-administrator guard refuses", () => {
  it("answers 409 and keeps the user's private saved views and questions", async () => {
    const res = await usersDELETE(del("radmin"));
    expect(res.status).toBe(409);
    expect(st.committed).toEqual([]);
  });

  it("an allowed deletion removes the row and the private views and questions together", async () => {
    st.refuse = false;
    const res = await usersDELETE(del("rother"));
    expect(res.status).toBe(200);
    expect(st.committed.sort()).toEqual(["savedGraphView.deleteMany", "savedQuestion.deleteMany", "user.delete"]);
  });
});
