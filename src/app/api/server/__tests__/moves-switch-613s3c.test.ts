import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #613 slice 3c: the switch and its undo (PATCH /api/server/moves/<companyId>). Server administrators only,
// checked before the body is read; the body is read as bytes with a 1024-byte cap; every write passes the session's
// claims down, where the directory write rechecks them under its locks.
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
const WHEN = "2026-12-08T10:00:00.000Z";
const MOVED = new Date("2026-12-08T11:00:00Z");
vi.mock("@/lib/directory/company-moves", async (orig) => {
  const real = await orig<typeof import("@/lib/directory/company-moves")>();
  return {
    ...real,
    switchCompany: async (...a: unknown[]) => { st.calls.push(["switch", ...a]); if (st.fail) throw st.fail; return { movedAt: MOVED, updatedAt: MOVED }; },
    undoSwitch: async (...a: unknown[]) => { st.calls.push(["undo", ...a]); if (st.fail) throw st.fail; return { updatedAt: MOVED }; },
  };
});

const req = (body: unknown) => new Request("http://x/api/server/moves/c1", { method: "PATCH", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const ctx = (companyId = "c1") => ({ params: Promise.resolve({ companyId }) });

beforeEach(() => {
  st.session = { error: null, isServerAdmin: true, loginId: "l1", actor: { loginId: "l1", sv: 1, ep: "e" } };
  st.calls = []; st.fail = null;
});

describe("card #613 3c: the switch route", () => {
  it("is for server administrators only, refused before the body is read", async () => {
    const one = await import("@/app/api/server/moves/[companyId]/route");
    for (const s of [{ isServerAdmin: false }, { signedOut: true }]) {
      st.session = { ...st.session, ...s };
      const r = req({ action: "switch", toCompanySlug: "neo", updatedAt: WHEN });
      expect((await one.PATCH(r, ctx())).status).toBe("signedOut" in s ? 401 : 403);
      expect(r.bodyUsed).toBe(false);
    }
    expect(st.calls).toEqual([]);
  });

  it("switches and undoes with the session's claims", async () => {
    const one = await import("@/app/api/server/moves/[companyId]/route");
    const a = await one.PATCH(req({ action: "switch", toCompanySlug: "neo", updatedAt: WHEN }), ctx());
    expect(a.status).toBe(200);
    expect(await a.json()).toEqual({ movedAt: MOVED.toISOString(), updatedAt: MOVED.toISOString() });
    const b = await one.PATCH(req({ action: "undo-switch", updatedAt: WHEN }), ctx());
    expect(b.status).toBe(200);
    expect(await b.json()).toEqual({ updatedAt: MOVED.toISOString() });
    const actor = st.session.actor;
    expect(st.calls).toEqual([
      ["switch", actor, { companyId: "c1", toCompanySlug: "neo", updatedAt: WHEN }],
      ["undo", actor, { companyId: "c1", updatedAt: WHEN }],
    ]);
  });

  it("refuses an unknown action, a missing or bad time, a long id and a body over 1024 bytes, writing nothing", async () => {
    const one = await import("@/app/api/server/moves/[companyId]/route");
    expect((await one.PATCH(req({ action: "rename", updatedAt: WHEN }), ctx())).status).toBe(400);
    expect((await one.PATCH(req({ toCompanySlug: "neo", updatedAt: WHEN }), ctx())).status).toBe(400);
    expect((await one.PATCH(req({ action: "switch", toCompanySlug: "neo" }), ctx())).status).toBe(400);
    expect((await one.PATCH(req({ action: "switch", toCompanySlug: "neo", updatedAt: "yesterday" }), ctx())).status).toBe(400);
    expect((await one.PATCH(req({ action: "undo-switch", updatedAt: WHEN }), ctx("x".repeat(65)))).status).toBe(400);
    expect((await one.PATCH(req("not json"), ctx())).status).toBe(400);
    const big = JSON.stringify({ action: "switch", toCompanySlug: "é".repeat(520), updatedAt: WHEN });
    expect([400, 413]).toContain((await one.PATCH(new Request("http://x", { method: "PATCH", body: big }), ctx())).status);
    expect(st.calls).toEqual([]);
  });

  it("answers each refusal with its status and sentence", async () => {
    const one = await import("@/app/api/server/moves/[companyId]/route");
    const { MoveError } = await import("@/lib/directory/company-moves");
    const { NotServerAdminError } = await import("@/lib/directory/dir-write");
    for (const [err, status] of [
      [new MoveError("This company isn't frozen. Reload the page.", 404), 404],
      [new MoveError("This move was changed since the page loaded. Reload the page.", 409), 409],
      [new MoveError("The address may use lowercase letters, digits and dashes, and starts with a letter or digit.", 400), 400],
      [new NotServerAdminError(), 403],
    ] as const) {
      st.fail = err;
      const r = await one.PATCH(req({ action: "switch", toCompanySlug: "neo", updatedAt: WHEN }), ctx());
      expect(r.status).toBe(status);
      if (err instanceof MoveError) expect((await r.json()).error).toBe(err.message);
      expect((await one.PATCH(req({ action: "undo-switch", updatedAt: WHEN }), ctx())).status).toBe(status);
    }
  });
});
