import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #612 S3a: the server security settings route. Server administrators only; validated;
// "turn on two-factor" needs the caller's own; every answer is what the server holds after it.

const st = vi.hoisted(() => ({
  session: { error: null as null | Response, actor: { loginId: "l1", sv: 1, ep: "E" } } as Record<string, unknown>,
  opts: [] as unknown[],
  saved: { requireTotp: false, deviceTrustDays: 30 },
  saves: [] as unknown[],
  ownTotp: true,
}));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async (o: unknown) => { st.opts.push(o); return st.session; } }));
vi.mock("@/lib/write-gate", () => ({ dirRoute: (h: unknown) => h }));
vi.mock("@/lib/directory/server-settings", () => ({ getServerSettings: async () => ({ ...st.saved }) }));
vi.mock("@/lib/directory/logins", () => {
  class OwnTotpRequiredError extends Error {}
  return {
    OwnTotpRequiredError,
    countActiveLoginsWithoutTotp: async () => 2,
    saveServerSecurity: async (actor: unknown, v: { requireTotp: boolean; deviceTrustDays: number }) => {
      if (v.requireTotp && !st.ownTotp) throw new OwnTotpRequiredError("own first");
      st.saves.push([actor, v]); st.saved = { ...v };
    },
  };
});

import { GET, PUT } from "../route";
const put = (b: unknown) => PUT(new Request("http://x/api/dir/security-settings", { method: "PUT", body: JSON.stringify(b) }));

beforeEach(() => {
  st.session = { error: null, actor: { loginId: "l1", sv: 1, ep: "E" } };
  st.opts = []; st.saves = []; st.saved = { requireTotp: false, deviceTrustDays: 30 }; st.ownTotp = true;
});

describe("card #612 S3a: /api/dir/security-settings", () => {
  it("asks for a server administrator's directory session (GET and PUT)", async () => {
    await GET(); await put({ requireTotp: false, deviceTrustDays: 30 });
    expect(st.opts).toEqual([{ serverAdmin: true }, { serverAdmin: true }]);
  });
  it("a refused session gets its refusal and changes nothing", async () => {
    st.session = { error: new Response("no", { status: 403 }) };
    expect((await GET()).status).toBe(403);
    expect((await put({ requireTotp: true, deviceTrustDays: 5 })).status).toBe(403);
    expect(st.saves).toEqual([]);
  });
  it("GET returns the settings and the server-wide pending count", async () => {
    expect(await (await GET()).json()).toEqual({ requireTotp: false, deviceTrustDays: 30, pendingLogins: 2 });
  });
  it("PUT saves as the session's actor and answers with what the server holds", async () => {
    const res = await put({ requireTotp: true, deviceTrustDays: 14 });
    expect(res.status).toBe(200);
    expect(st.saves).toEqual([[{ loginId: "l1", sv: 1, ep: "E" }, { requireTotp: true, deviceTrustDays: 14 }]]);
    expect(await res.json()).toEqual({ requireTotp: true, deviceTrustDays: 14, pendingLogins: 2 });
  });
  it("bad input → 400, nothing saved", async () => {
    for (const b of [{}, { requireTotp: "yes", deviceTrustDays: 5 }, { requireTotp: true, deviceTrustDays: 0 }, { requireTotp: true, deviceTrustDays: 366 }, { requireTotp: true, deviceTrustDays: 2.5 }, null]) {
      expect((await put(b)).status, JSON.stringify(b)).toBe(400);
    }
    expect(st.saves).toEqual([]);
  });
  it("turning two-factor on without your own → 409 with the unchanged settings", async () => {
    st.ownTotp = false;
    const res = await put({ requireTotp: true, deviceTrustDays: 30 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ requireTotp: false, deviceTrustDays: 30 });
  });
});
