import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #753 slice A: the server's own settings routes (Admin › Server). Server administrators only; every
// write passes the session's claims down, where the directory write rechecks them under its locks.
const st = vi.hoisted(() => ({
  session: { error: null, isServerAdmin: true, loginId: "l1", actor: { loginId: "l1", sv: 1, ep: "e" } } as Record<string, unknown>,
  calls: [] as unknown[][],
  fail: null as Error | null,
}));
vi.mock("@/lib/auth-guard", () => ({
  getDirectorySession: async (o: { serverAdmin?: boolean } = {}) => {
    if (o.serverAdmin && !st.session.isServerAdmin) {
      const { NextResponse } = await import("next/server");
      return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
    }
    return st.session;
  },
}));
const view = { enabled: false, autoTime: "02:00", storedZone: null, zone: "UTC" };
vi.mock("@/lib/backup/server-auto", () => ({
  getServerAutoView: async () => view,
  getServerIdentity: async () => ({ id: "a".repeat(24), name: "Main" }),
  saveServerAutoSettings: async (...a: unknown[]) => { st.calls.push(["save", ...a]); if (st.fail) throw st.fail; },
  setServerAutoEnabled: async (...a: unknown[]) => { st.calls.push(["enable", ...a]); if (st.fail) throw st.fail; },
  setServerName: async (...a: unknown[]) => { st.calls.push(["name", ...a]); if (st.fail) throw st.fail; },
  createServerPendingKey: async (...a: unknown[]) => { st.calls.push(["key", ...a]); return { keyFile: Buffer.from("k"), fileName: "YoSched key.yosched-key", keyId: "k" }; },
  verifyServerPendingKey: async (...a: unknown[]) => { st.calls.push(["verify", ...a]); },
}));

const put = (body: unknown) => new Request("http://x/api/server/backup/auto", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

beforeEach(() => {
  st.session = { error: null, isServerAdmin: true, loginId: "l1", actor: { loginId: "l1", sv: 1, ep: "e" } };
  st.calls = []; st.fail = null;
});

describe("the server's backup routes", () => {
  it("are for server administrators only", async () => {
    st.session.isServerAdmin = false;
    const auto = await import("@/app/api/server/backup/auto/route");
    const name = await import("@/app/api/server/name/route");
    expect((await auto.GET()).status).toBe(403);
    expect((await auto.PUT(put({ enabled: true }))).status).toBe(403);
    expect((await name.PUT(new Request("http://x", { method: "PUT", body: JSON.stringify({ name: "x" }) }))).status).toBe(403);
    expect(st.calls).toEqual([]);
  });

  it("pass the session's claims to every write; a stale page is a 409, an ended session a 401", async () => {
    const auto = await import("@/app/api/server/backup/auto/route");
    const { AutoConflictError } = await import("@/lib/backup/auto-service");
    const { SessionEndedError } = await import("@/lib/directory/dir-write");
    const body = { zoneAtLoad: null, versionAtLoad: "2026-12-07T00:00:00.000Z", timeZone: "UTC", autoTime: "03:00", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10 };
    expect((await auto.PUT(put(body))).status).toBe(200);
    expect(st.calls[0]).toEqual(["save", { loginId: "l1", sv: 1, ep: "e" }, { autoTime: "03:00", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10 }, null, "UTC", "2026-12-07T00:00:00.000Z"]);
    expect((await auto.PUT(put({ ...body, keepDaily: 0 }))).status).toBe(400);
    st.fail = new AutoConflictError("The time zone was changed since this page was opened. Reload the page.");
    expect((await auto.PUT(put(body))).status).toBe(409);
    st.fail = new SessionEndedError();
    expect((await auto.PUT(put({ enabled: false }))).status).toBe(401);
  });

  it("the key file is sent once, as a download", async () => {
    const key = await import("@/app/api/server/backup/auto/key/route");
    const res = await key.POST(new Request("http://x", { method: "POST", body: JSON.stringify({ passphrase: "p".repeat(12) }) }));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("YoSched key.yosched-key");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(st.calls[0][0]).toBe("key");
  });

  it("are directory addresses: a browser on Admin › Server (no schedule) may call them", async () => {
    const { classifyAddress } = await import("@/lib/address");
    const { prefixFetchPath } = await import("@/lib/fetch-prefix");
    for (const p of ["/api/server/name", "/api/server/backup/auto", "/api/server/backup/auto/key", "/api/server/backup/auto/verify"]) {
      expect(classifyAddress(p).kind, p).toBe("directory");
      expect(prefixFetchPath(p, null, null), p).toBe(`/yosched${p}`);
    }
  });

  it("renames the server", async () => {
    const name = await import("@/app/api/server/name/route");
    const res = await name.PUT(new Request("http://x", { method: "PUT", body: JSON.stringify({ name: "North server" }) }));
    expect(res.status).toBe(200);
    expect(st.calls[0]).toEqual(["name", { loginId: "l1", sv: 1, ep: "e" }, "North server"]);
    expect((await name.PUT(new Request("http://x", { method: "PUT", body: JSON.stringify({ name: 5 }) }))).status).toBe(400);
  });
});
