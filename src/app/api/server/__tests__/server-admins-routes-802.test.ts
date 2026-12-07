import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #802: the server administrators' routes. Server administrators only, checked before the body is read; the
// body is read as bytes with a 1024-byte cap; every write passes the session's claims down, where the directory
// write rechecks them under its locks.
const st = vi.hoisted(() => ({
  session: { error: null, isServerAdmin: true, loginId: "l1", actor: { loginId: "l1", sv: 1, ep: "e" } } as Record<string, unknown>,
  calls: [] as unknown[][],
  fail: null as Error | null,
}));
vi.mock("@/lib/auth-guard", () => ({
  getDirectorySession: async (o: { serverAdmin?: boolean } = {}) => {
    const { NextResponse } = await import("next/server");
    if (st.session.signedOut) return { error: NextResponse.json({ error: "Sign in" }, { status: 401 }) };
    if (o.serverAdmin && !st.session.isServerAdmin) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
    return st.session;
  },
}));
vi.mock("@/lib/directory/logins", async (orig) => {
  const real = await orig<typeof import("@/lib/directory/logins")>();
  return {
    ...real,
    addServerAdminByEmail: async (...a: unknown[]) => { st.calls.push(["add", ...a]); if (st.fail) throw st.fail; return { id: "l2", name: "Someone", email: "user-2@example.com" }; },
    removeServerAdmin: async (...a: unknown[]) => { st.calls.push(["remove", ...a]); if (st.fail) throw st.fail; },
  };
});

const req = (method: string, body?: unknown) => new Request("http://x/api/server/admins", { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body) });
const ctx = (id = "l2") => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  st.session = { error: null, isServerAdmin: true, loginId: "l1", actor: { loginId: "l1", sv: 1, ep: "e" } };
  st.calls = []; st.fail = null;
});

describe("the server administrators' routes (card #802)", () => {
  it("are for server administrators only, refused before the body is read", async () => {
    const list = await import("@/app/api/server/admins/route");
    const one = await import("@/app/api/server/admins/[id]/route");
    for (const s of [{ isServerAdmin: false }, { signedOut: true }]) {
      st.session = { ...st.session, ...s };
      const expected = "signedOut" in s ? 401 : 403;
      const body = req("POST", { email: "user-2@example.com" });
      expect((await list.POST(body)).status).toBe(expected);
      expect(body.bodyUsed).toBe(false);
      expect((await one.DELETE(req("DELETE"), ctx())).status).toBe(expected);
    }
    expect(st.calls).toEqual([]);
  });

  it("adds and removes with the session's claims", async () => {
    const list = await import("@/app/api/server/admins/route");
    const one = await import("@/app/api/server/admins/[id]/route");
    const a = await list.POST(req("POST", { email: "user-2@example.com" }));
    expect(a.status).toBe(201);
    expect(await a.json()).toEqual({ id: "l2", name: "Someone", email: "user-2@example.com" });
    const d = await one.DELETE(req("DELETE"), ctx("l2"));
    expect(d.status).toBe(200);
    expect(st.calls).toEqual([["add", { loginId: "l1", sv: 1, ep: "e" }, "user-2@example.com"], ["remove", { loginId: "l1", sv: 1, ep: "e" }, "l2"]]);
  });

  it("refuses a bad body (400) and a body over 1024 bytes (413) without calling the write", async () => {
    const list = await import("@/app/api/server/admins/route");
    expect((await list.POST(req("POST", { email: 5 }))).status).toBe(400);
    expect((await list.POST(req("POST", {}))).status).toBe(400);
    expect((await list.POST(req("POST", "not json"))).status).toBe(400);
    expect((await list.POST(req("POST", { email: "x".repeat(1100) }))).status).toBe(413);
    const one = await import("@/app/api/server/admins/[id]/route");
    expect((await one.DELETE(req("DELETE"), ctx("x".repeat(65)))).status).toBe(400);
    expect(st.calls).toEqual([]);
  });

  it("answers the write's refusals with their status and sentence", async () => {
    const { ServerAdminChangeError, ServerAdminGuardError, SERVER_ADMIN_GUARD } = await import("@/lib/directory/logins");
    const list = await import("@/app/api/server/admins/route");
    const one = await import("@/app/api/server/admins/[id]/route");
    st.fail = new ServerAdminChangeError("Nobody signs in on this server with that email.", 404);
    const a = await list.POST(req("POST", { email: "user-9@example.com" }));
    expect(a.status).toBe(404);
    expect((await a.json()).error).toBe("Nobody signs in on this server with that email.");
    st.fail = new ServerAdminGuardError();
    const d = await one.DELETE(req("DELETE"), ctx("l1"));
    expect(d.status).toBe(409);
    expect((await d.json()).error).toBe(SERVER_ADMIN_GUARD);
  });
});
