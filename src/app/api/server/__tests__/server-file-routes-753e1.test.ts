import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextResponse } from "next/server";

// Card #753 slice E1: the server file's routes. The download is the server file (Server Admin only, checked
// again after the build, before any byte is sent); checking and restoring a part are Server Admin only,
// decided before the body is read (PLAN tests 4 and 9).

const st = vi.hoisted(() => ({
  who: { loginId: "ladmin", isServerAdmin: true },
  saNow: true,
  built: 0,
  calls: [] as { fn: string; o: Record<string, unknown> }[],
}));
vi.mock("@/lib/auth-guard", () => ({
  getDirectorySession: async () => (st.who.loginId
    ? { error: null, loginId: st.who.loginId, isServerAdmin: st.who.isServerAdmin, actor: { loginId: st.who.loginId, sv: 1, ep: "e" } }
    : { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) }),
}));
vi.mock("@/lib/directory/delete", () => ({ isServerAdminNow: async () => st.saNow }));
vi.mock("@/lib/backup/server-backup", () => ({
  createServerBackupFile: async () => { st.built++; return { bytes: Buffer.from("server-file"), createdAt: new Date("2026-12-07T08:00:00Z"), scheduleIds: [] as string[] }; },
  ServerBackupChangedError: class extends Error {},
  ServerBackupTooBigError: class extends Error {},
}));
vi.mock("@/lib/backup/server-restore", () => ({
  checkServerFile: async (o: Record<string, unknown>) => { st.calls.push({ fn: "check", o }); return { kind: "server", companies: [] }; },
  restoreServerPart: async (o: Record<string, unknown>) => { st.calls.push({ fn: "restore", o }); return { part: o.part }; },
  ServerRestoreError: class extends Error { constructor(m: string, readonly status: number) { super(m); } },
}));

beforeEach(() => { st.who = { loginId: "ladmin", isServerAdmin: true }; st.saNow = true; st.built = 0; st.calls = []; });

const unread = () => {
  const flag = { read: false };
  const req = (url: string) => new Request(url, {
    method: "POST", duplex: "half", headers: { "content-type": "multipart/form-data; boundary=x" },
    body: new ReadableStream({ pull(c) { flag.read = true; c.close(); } }, { highWaterMark: 0 }),
  } as RequestInit);
  return { flag, req };
};
function form(fields: Record<string, string>, withKey = false): FormData {
  const f = new FormData();
  f.set("file", new Blob([new Uint8Array([1, 2, 3])]));
  if (withKey) f.set("keyfile", new Blob([new Uint8Array([4, 5])]));
  for (const [k, v] of Object.entries(fields)) f.set(k, v);
  return f;
}

describe("card #753 E1: the server file's routes", () => {
  it("the download is the server file for a Server Admin; anyone else 403; a Server Admin demoted during the build gets 403 and no bytes (PLAN test 4)", async () => {
    const { POST } = await import("@/app/api/backup/directory/route");
    const call = () => POST(new Request("http://t/api/backup/directory", { method: "POST", body: JSON.stringify({ passphrase: "a passphrase long enough" }) }));
    const ok = await call();
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-disposition")).toMatch(/yosched-server-2026-12-07-08-00\.yosched-backup/);
    expect(Buffer.from(await ok.arrayBuffer()).toString()).toBe("server-file");
    st.who = { loginId: "lca", isServerAdmin: false };
    expect((await call()).status).toBe(403);
    expect(st.built).toBe(1);
    st.who = { loginId: "lsa2", isServerAdmin: true }; st.saNow = false;
    const demoted = await call();
    expect(demoted.status).toBe(403);
    expect(await demoted.text()).not.toContain("server-file");
  });

  it("check and restore: signed out 401, not a Server Admin 403, before the body is read (PLAN test 9)", async () => {
    for (const p of ["check", "restore"]) {
      const { POST } = await import(`@/app/api/server/backup/${p}/route`);
      const { flag, req } = unread();
      st.who = { loginId: "", isServerAdmin: false };
      expect((await POST(req(`http://t/api/server/backup/${p}`))).status).toBe(401);
      st.who = { loginId: "lca", isServerAdmin: false };
      expect((await POST(req(`http://t/api/server/backup/${p}`))).status).toBe(403);
      expect(flag.read).toBe(false);
    }
    expect(st.calls).toEqual([]);
  });

  it("check passes the file, key file, passphrase and the company asked about; restore needs REPLACE and a known part", async () => {
    const check = (await import("@/app/api/server/backup/check/route")).POST;
    const restore = (await import("@/app/api/server/backup/restore/route")).POST;
    const res = await check(new Request("http://t/api/server/backup/check", { method: "POST", body: form({ passphrase: "pp", companyId: "cx" }, true) }));
    expect(res.status).toBe(200);
    expect(st.calls[0]).toMatchObject({ fn: "check", o: { passphrase: "pp", companyId: "cx" } });
    expect(Buffer.isBuffer(st.calls[0].o.keyFile)).toBe(true);
    expect((await restore(new Request("http://t/api/server/backup/restore", { method: "POST", body: form({ passphrase: "pp", part: "schedule", scheduleId: "sa", confirm: "nope" }) }))).status).toBe(400);
    expect((await restore(new Request("http://t/api/server/backup/restore", { method: "POST", body: form({ passphrase: "pp", part: "all", confirm: "REPLACE" }) }))).status).toBe(400);
    const ok = await restore(new Request("http://t/api/server/backup/restore", { method: "POST", body: form({ passphrase: "pp", part: "company", companyId: "cx", confirm: "REPLACE", choices: JSON.stringify({ sb: { leave: true } }) }) }));
    expect(ok.status).toBe(200);
    expect(st.calls[1]).toMatchObject({ fn: "restore", o: { part: "company", companyId: "cx", choices: { sb: { leave: true } } } });
  });
});
