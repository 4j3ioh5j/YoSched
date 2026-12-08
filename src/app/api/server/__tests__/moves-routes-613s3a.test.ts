import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #613 slice 3a: freezing a company for its move, and unfreezing it. Server administrators only, checked before
// the body is read; the body is read as bytes with a 1024-byte cap; every write passes the session's claims down,
// where the directory write rechecks them under its locks. A drain of the company's schedules that runs past its
// time answers 503, writing nothing.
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
const FROZEN = new Date("2026-12-08T10:00:00Z");
const WHEN = "2026-12-08T10:00:00.000Z";
vi.mock("@/lib/directory/company-moves", async (orig) => {
  const real = await orig<typeof import("@/lib/directory/company-moves")>();
  return {
    ...real,
    freezeCompany: async (...a: unknown[]) => { st.calls.push(["freeze", ...a]); if (st.fail) throw st.fail; return { frozenAt: FROZEN, updatedAt: FROZEN }; },
    unfreezeCompany: async (...a: unknown[]) => { st.calls.push(["unfreeze", ...a]); if (st.fail) throw st.fail; },
  };
});

const req = (method: string, body: unknown) => new Request("http://x/api/server/moves", { method, headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const ctx = (companyId = "c1") => ({ params: Promise.resolve({ companyId }) });

beforeEach(() => {
  st.session = { error: null, isServerAdmin: true, loginId: "l1", actor: { loginId: "l1", sv: 1, ep: "e" } };
  st.calls = []; st.fail = null;
});

describe("card #613 3a: the move routes", () => {
  it("are for server administrators only, refused before the body is read", async () => {
    const list = await import("@/app/api/server/moves/route");
    const one = await import("@/app/api/server/moves/[companyId]/route");
    for (const s of [{ isServerAdmin: false }, { signedOut: true }]) {
      st.session = { ...st.session, ...s };
      const expected = "signedOut" in s ? 401 : 403;
      const a = req("POST", { companyId: "c1", serverId: "os1" });
      expect((await list.POST(a)).status).toBe(expected);
      expect(a.bodyUsed).toBe(false);
      const b = req("DELETE", { updatedAt: WHEN });
      expect((await one.DELETE(b, ctx())).status).toBe(expected);
      expect(b.bodyUsed).toBe(false);
    }
    expect(st.calls).toEqual([]);
  });

  it("freezes and unfreezes with the session's claims", async () => {
    const list = await import("@/app/api/server/moves/route");
    const one = await import("@/app/api/server/moves/[companyId]/route");
    const a = await list.POST(req("POST", { companyId: "c1", serverId: "os1" }));
    expect(a.status).toBe(201);
    expect(await a.json()).toEqual({ frozenAt: WHEN, updatedAt: WHEN });
    const d = await one.DELETE(req("DELETE", { updatedAt: WHEN }), ctx());
    expect(d.status).toBe(200);
    const actor = st.session.actor;
    expect(st.calls).toEqual([
      ["freeze", actor, { companyId: "c1", serverId: "os1" }],
      ["unfreeze", actor, { companyId: "c1", updatedAt: WHEN }],
    ]);
  });

  it("refuses a body over 1024 bytes (counted in bytes) and wrong types, writing nothing", async () => {
    const list = await import("@/app/api/server/moves/route");
    const one = await import("@/app/api/server/moves/[companyId]/route");
    const big = JSON.stringify({ companyId: "c1", serverId: "é".repeat(520) });
    expect(big.length).toBeLessThan(1024);
    expect([400, 413]).toContain((await list.POST(new Request("http://x", { method: "POST", body: big }))).status);
    expect((await list.POST(req("POST", { companyId: 5, serverId: "os1" }))).status).toBe(400);
    expect((await list.POST(req("POST", { companyId: "c1" }))).status).toBe(400);
    expect((await list.POST(req("POST", "not json"))).status).toBe(400);
    expect((await one.DELETE(req("DELETE", {}), ctx())).status).toBe(400);
    expect((await one.DELETE(req("DELETE", { updatedAt: "yesterday" }), ctx())).status).toBe(400);
    expect((await one.DELETE(req("DELETE", { updatedAt: WHEN }), ctx("x".repeat(65)))).status).toBe(400);
    expect(st.calls).toEqual([]);
  });

  it("answers each refusal with its status and sentence; a drain past its time is 503", async () => {
    const list = await import("@/app/api/server/moves/route");
    const one = await import("@/app/api/server/moves/[companyId]/route");
    const { MoveError } = await import("@/lib/directory/company-moves");
    const { SessionEndedError, NotServerAdminError } = await import("@/lib/directory/dir-write");
    const { GateDrainTimeoutError } = await import("@/lib/write-gate");
    for (const [err, status] of [
      [new MoveError("This company isn't here any more. Reload the page.", 404), 404],
      [new MoveError("This company is already frozen for a move. Reload the page.", 409), 409],
      [new MoveError("Choose a company and a server from the list.", 400), 400],
      [new SessionEndedError(), 401],
      [new NotServerAdminError(), 403],
      [new GateDrainTimeoutError(), 503],
    ] as const) {
      st.fail = err;
      const r = await list.POST(req("POST", { companyId: "c1", serverId: "os1" }));
      expect(r.status).toBe(status);
      if (err instanceof MoveError) expect((await r.json()).error).toBe(err.message);
      expect((await one.DELETE(req("DELETE", { updatedAt: WHEN }), ctx())).status).toBe(status);
    }
  });
});
