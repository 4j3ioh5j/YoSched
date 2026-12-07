import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #613 slice 2: the other servers' routes. Server administrators only, checked before the body is read; the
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
const row = { id: "os1", name: "East", address: "https://east.example.com", createdAt: new Date("2026-12-07T10:00:00Z"), updatedAt: new Date("2026-12-07T11:00:00Z") };
vi.mock("@/lib/directory/other-servers", async (orig) => {
  const real = await orig<typeof import("@/lib/directory/other-servers")>();
  return {
    ...real,
    addOtherServer: async (...a: unknown[]) => { st.calls.push(["add", ...a]); if (st.fail) throw st.fail; return row; },
    editOtherServer: async (...a: unknown[]) => { st.calls.push(["edit", ...a]); if (st.fail) throw st.fail; return row; },
    removeOtherServer: async (...a: unknown[]) => { st.calls.push(["remove", ...a]); if (st.fail) throw st.fail; },
  };
});

const req = (method: string, body: unknown) => new Request("http://x/api/server/servers", { method, headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const ctx = (id = "os1") => ({ params: Promise.resolve({ id }) });
const WHEN = "2026-12-07T11:00:00.000Z";

beforeEach(() => {
  st.session = { error: null, isServerAdmin: true, loginId: "l1", actor: { loginId: "l1", sv: 1, ep: "e" } };
  st.calls = []; st.fail = null;
});

describe("the other servers' routes (card #613 slice 2)", () => {
  it("are for server administrators only, refused before the body is read", async () => {
    const list = await import("@/app/api/server/servers/route");
    const one = await import("@/app/api/server/servers/[id]/route");
    for (const s of [{ isServerAdmin: false }, { signedOut: true }]) {
      st.session = { ...st.session, ...s };
      const expected = "signedOut" in s ? 401 : 403;
      const body = req("POST", { name: "East", address: "https://east.example.com" });
      expect((await list.POST(body)).status).toBe(expected);
      expect(body.bodyUsed).toBe(false);
      expect((await one.PATCH(req("PATCH", { name: "E", address: "https://e.example.com", updatedAt: WHEN }), ctx())).status).toBe(expected);
      expect((await one.DELETE(req("DELETE", { updatedAt: WHEN }), ctx())).status).toBe(expected);
    }
    expect(st.calls).toEqual([]);
  });

  it("adds, edits and removes with the session's claims", async () => {
    const list = await import("@/app/api/server/servers/route");
    const one = await import("@/app/api/server/servers/[id]/route");
    const a = await list.POST(req("POST", { name: "East", address: "https://east.example.com" }));
    expect(a.status).toBe(201);
    expect(await a.json()).toEqual({ id: "os1", name: "East", address: "https://east.example.com", updatedAt: "2026-12-07T11:00:00.000Z" });
    expect((await one.PATCH(req("PATCH", { name: "E", address: "https://e.example.com", updatedAt: WHEN }), ctx())).status).toBe(200);
    expect((await one.DELETE(req("DELETE", { updatedAt: WHEN }), ctx())).status).toBe(200);
    const actor = st.session.actor;
    expect(st.calls).toEqual([
      ["add", actor, { name: "East", address: "https://east.example.com" }],
      ["edit", actor, "os1", { name: "E", address: "https://e.example.com" }, WHEN],
      ["remove", actor, "os1", WHEN],
    ]);
  });

  it("refuses a body over 1024 bytes (counted in bytes, not characters) and wrong types, writing nothing", async () => {
    const list = await import("@/app/api/server/servers/route");
    const one = await import("@/app/api/server/servers/[id]/route");
    const big = JSON.stringify({ name: "é".repeat(520), address: "https://east.example.com" }); // under 1024 characters, over 1024 bytes
    expect(big.length).toBeLessThan(1024);
    expect([400, 413]).toContain((await list.POST(new Request("http://x", { method: "POST", body: big }))).status);
    expect((await list.POST(req("POST", { name: 5, address: "https://east.example.com" }))).status).toBe(400);
    expect((await list.POST(req("POST", "not json"))).status).toBe(400);
    expect((await one.PATCH(req("PATCH", { name: "E", address: "https://e.example.com" }), ctx())).status).toBe(400); // no updatedAt
    expect((await one.DELETE(req("DELETE", { updatedAt: 5 }), ctx())).status).toBe(400);
    expect((await one.DELETE(req("DELETE", { updatedAt: "yesterday" }), ctx())).status).toBe(400);
    expect(st.calls).toEqual([]);
  });

  it("answers each refusal with its status and sentence", async () => {
    const list = await import("@/app/api/server/servers/route");
    const one = await import("@/app/api/server/servers/[id]/route");
    const { OtherServerError } = await import("@/lib/directory/other-servers");
    const { SessionEndedError, NotServerAdminError } = await import("@/lib/directory/dir-write");
    for (const [err, status] of [
      [new OtherServerError("Another server in the list has that address.", 409), 409],
      [new OtherServerError("That is this server's address.", 400), 400],
      [new OtherServerError("This server was changed or removed since the page loaded. Reload the page.", 404), 404],
      [new SessionEndedError(), 401],
      [new NotServerAdminError(), 403],
    ] as const) {
      st.fail = err;
      const r = await list.POST(req("POST", { name: "East", address: "https://east.example.com" }));
      expect(r.status).toBe(status);
      if (err instanceof OtherServerError) expect((await r.json()).error).toBe(err.message);
      expect((await one.DELETE(req("DELETE", { updatedAt: WHEN }), ctx())).status).toBe(status);
    }
  });
});
