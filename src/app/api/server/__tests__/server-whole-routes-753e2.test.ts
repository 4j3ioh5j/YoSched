import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";

// Card #753 slice E2: the routes of the new parts. "server", "fill" and "move" through the restore route (REPLACE,
// a known part, a company name and address for "move"); the safety copies: listed and restored by name, Server
// Admin only, decided before the body is read; a run that stopped names its safety copy (PLAN tests 4, 10).

const st = vi.hoisted(() => ({
  who: { loginId: "ladmin", isServerAdmin: true },
  calls: [] as Record<string, unknown>[],
  fail: null as null | Error,
}));
vi.mock("@/lib/auth-guard", () => ({
  getDirectorySession: async () => (st.who.loginId
    ? { error: null, loginId: st.who.loginId, isServerAdmin: st.who.isServerAdmin, actor: { loginId: st.who.loginId, sv: 1, ep: "e" } }
    : { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }),
}));
vi.mock("@/lib/backup/server-restore", () => {
  class ServerRestoreError extends Error { constructor(m: string, readonly status: number) { super(m); } }
  class ServerRunError extends Error { readonly status = 500; constructor(m: string, readonly safetyFile: string) { super(m); } }
  return {
    ServerRestoreError, ServerRunError,
    serverSafetyDir: () => "/nonexistent-e2-test-folder",
    listServerSafety: async () => [],
    checkServerFile: async () => ({ kind: "server", companies: [] }),
    restoreServerPart: async (o: Record<string, unknown>) => { st.calls.push(o); if (st.fail) throw st.fail; return { part: o.part }; },
  };
});

beforeEach(() => { st.who = { loginId: "ladmin", isServerAdmin: true }; st.calls = []; st.fail = null; });

function form(fields: Record<string, string>, file = true): FormData {
  const f = new FormData();
  if (file) f.set("file", new Blob([new Uint8Array([1, 2, 3])]));
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}
const post = async (route: string, body: FormData) => (await import(`@/app/api/server/backup/${route}/route`)).POST(new Request(`http://t/api/server/backup/${route}`, { method: "POST", body }));

describe("card #753 E2: the whole-server routes", () => {
  it("restore: server and fill pass through; move needs a company, a name and an address; an unknown part is 400", async () => {
    expect((await post("restore", form({ passphrase: "pp", part: "server", confirm: "REPLACE" }))).status).toBe(200);
    expect((await post("restore", form({ passphrase: "pp", part: "fill", confirm: "REPLACE" }))).status).toBe(200);
    expect((await post("restore", form({ passphrase: "pp", part: "move", confirm: "REPLACE", companyId: "cx", name: "", slug: "co-x" }))).status).toBe(400);
    expect((await post("restore", form({ passphrase: "pp", part: "move", confirm: "REPLACE", name: "X", slug: "co-x" }))).status).toBe(400);
    const ok = await post("restore", form({ passphrase: "pp", part: "move", confirm: "REPLACE", companyId: "cx", name: "Company X moved", slug: "co-x-moved", withAccess: "true" }));
    expect(ok.status).toBe(200);
    expect((await post("restore", form({ passphrase: "pp", part: "everything", confirm: "REPLACE" }))).status).toBe(400);
    expect(st.calls.map((c) => c.part)).toEqual(["server", "fill", "move"]);
    expect(st.calls[2]).toMatchObject({ companyId: "cx", name: "Company X moved", slug: "co-x-moved", withAccess: true });
  });

  it("a run that stopped answers 500 with the safety copy that puts the server back", async () => {
    const { ServerRunError } = await import("@/lib/backup/server-restore");
    st.fail = new (ServerRunError as unknown as new (m: string, f: string) => Error)("The restore stopped", "pre-restore-2026-12-07T10-00-00-000Z.yosched-backup");
    const r = await post("restore", form({ passphrase: "pp", part: "server", confirm: "REPLACE" }));
    expect(r.status).toBe(500);
    expect(await r.json()).toMatchObject({ safetyFile: "pre-restore-2026-12-07T10-00-00-000Z.yosched-backup" });
  });

  it("safety copies: signed out 401, not a Server Admin 403 (list and put back); put back needs a name, a passphrase and REPLACE", async () => {
    const { GET } = await import("@/app/api/server/backup/safety/route");
    st.who = { loginId: "", isServerAdmin: false };
    expect((await GET()).status).toBe(401);
    expect((await post("safety", form({ safetyName: "x", passphrase: "pp", confirm: "REPLACE" }, false))).status).toBe(401);
    st.who = { loginId: "lca", isServerAdmin: false };
    expect((await GET()).status).toBe(403);
    expect((await post("safety", form({ safetyName: "x", passphrase: "pp", confirm: "REPLACE" }, false))).status).toBe(403);
    st.who = { loginId: "ladmin", isServerAdmin: true };
    expect(await (await GET()).json()).toEqual({ copies: [] });
    expect((await post("safety", form({ safetyName: "x", confirm: "REPLACE" }, false))).status).toBe(400);
    expect((await post("safety", form({ safetyName: "x", passphrase: "pp", confirm: "no" }, false))).status).toBe(400);
    expect(st.calls).toEqual([]);
    const ok = await post("safety", form({ safetyName: "pre-restore-2026-12-07T10-00-00-000Z.yosched-backup", passphrase: "pp", confirm: "REPLACE" }, false));
    expect(ok.status).toBe(200);
    expect(st.calls[0]).toMatchObject({ part: "server", safetyName: "pre-restore-2026-12-07T10-00-00-000Z.yosched-backup", passphrase: "pp" });
  });
});
