import { describe, it, expect, vi, beforeEach } from "vitest";

// Card #686: POST /api/dir/rebuild (rebuild from a logins backup), POST /api/dir/rebuild/[id]/resume
// and DELETE /api/dir/rebuild/[id]. Server administrators only, checked before the upload is read;
// each refusal maps to a status the page can show.

const st = vi.hoisted(() => ({
  session: { error: null as null | Response, actor: { loginId: "l1", sv: 1, ep: "E" } } as Record<string, unknown>,
  opts: [] as unknown[],
  uploads: 0,
  calls: [] as unknown[],
  fail: null as null | Error,
}));
vi.mock("@/lib/auth-guard", () => ({ getDirectorySession: async (o: unknown) => { st.opts.push(o); return st.session; } }));
vi.mock("@/lib/write-gate", () => ({ dirRoute: (h: unknown) => h }));
vi.mock("@/app/api/backup/http", async (orig) => {
  const real = await orig<typeof import("@/app/api/backup/http")>();
  return {
    refusal: real.refusal,
    readUpload: async (req: Request) => { st.uploads++; return real.readUpload(req); },
  };
});
vi.mock("@/lib/directory/rebuild", () => {
  class NotRebuildingError extends Error {}
  return {
    NotRebuildingError,
    readRebuildFile: async (bytes: Buffer, passphrase: string, keyFile: Buffer | null) => {
      st.calls.push(["read", bytes.toString(), passphrase, keyFile?.toString() ?? null]);
      if (st.fail) throw st.fail;
      return { kind: "directory", format: 5 };
    },
    rebuildFromLoginsBackup: async (actor: unknown, payload: unknown) => {
      st.calls.push(["rebuild", actor, payload]);
      return { companies: 1, schedules: 2, skipped: [], skippedAddresses: 0, done: ["s1", "s2"], unfinished: [] };
    },
    resumeRebuilding: async (actor: unknown, id: string) => { st.calls.push(["resume", actor, id]); if (st.fail) throw st.fail; return { id, status: "ready" }; },
    discardRebuilding: async (actor: unknown, id: string) => { st.calls.push(["discard", actor, id]); if (st.fail) throw st.fail; },
  };
});

import { POST as REBUILD } from "../route";
import { POST as RESUME } from "../[id]/resume/route";
import { DELETE as DISCARD } from "../[id]/route";
import { NotRebuildingError } from "@/lib/directory/rebuild";
import { FirstRunOpenError } from "@/lib/directory/provision";
import { NotServerAdminError, SessionEndedError } from "@/lib/directory/dir-write";
import { BackupFileError } from "@/lib/backup/format";

const actor = { loginId: "l1", sv: 1, ep: "E" };
function upload(withKey = false) {
  const f = new FormData();
  f.set("file", new Blob(["FILE"]), "logins.yosched");
  f.set("passphrase", "pw-123");
  if (withKey) f.set("keyfile", new Blob(["KEY"]), "k.key");
  return new Request("http://x/api/dir/rebuild", { method: "POST", body: f });
}
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  st.session = { error: null, actor };
  st.opts = []; st.uploads = 0; st.calls = []; st.fail = null;
});

describe("card #686: POST /api/dir/rebuild", () => {
  it("server administrators only, decided before the upload is read", async () => {
    st.session = { error: new Response("no", { status: 403 }) };
    expect((await REBUILD(upload())).status).toBe(403);
    expect(st.opts).toEqual([{ serverAdmin: true }]);
    expect(st.uploads).toBe(0);
    expect(st.calls).toEqual([]);
  });
  it("decodes the file with its passphrase and key file, then rebuilds as the signed-in administrator", async () => {
    const res = await REBUILD(upload(true));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ companies: 1, schedules: 2, skipped: [], skippedAddresses: 0, done: ["s1", "s2"], unfinished: [] });
    expect(st.calls).toEqual([["read", "FILE", "pw-123", "KEY"], ["rebuild", actor, { kind: "directory", format: 5 }]]);
  });
  it("a file that isn't a usable logins backup (a schedule backup, an older format): 422, nothing rebuilt", async () => {
    st.fail = new BackupFileError("This is a schedule backup, not a logins backup.");
    const res = await REBUILD(upload());
    expect(res.status).toBe(422);
    expect((await res.json()).error).toMatch(/schedule backup/);
    expect(st.calls.filter((c) => (c as string[])[0] === "rebuild")).toEqual([]);
  });
  it("maps the rebuild's refusals", async () => {
    for (const [err, code] of [[new FirstRunOpenError(), 409], [new SessionEndedError(), 401], [new NotServerAdminError(), 403]] as const) {
      st.fail = err;
      expect((await REBUILD(upload())).status).toBe(code);
    }
  });
});

describe("card #686: POST /api/dir/rebuild/[id]/resume and DELETE /api/dir/rebuild/[id]", () => {
  it("server administrators only", async () => {
    st.session = { error: new Response("no", { status: 403 }) };
    expect((await RESUME(new Request("http://x", { method: "POST" }), ctx("s1"))).status).toBe(403);
    expect((await DISCARD(new Request("http://x", { method: "DELETE" }), ctx("s1"))).status).toBe(403);
    expect(st.opts).toEqual([{ serverAdmin: true }, { serverAdmin: true }]);
    expect(st.calls).toEqual([]);
  });
  it("resume finishes the schedule; discard removes it", async () => {
    const r = await RESUME(new Request("http://x", { method: "POST" }), ctx("s1"));
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ id: "s1", status: "ready" });
    const d = await DISCARD(new Request("http://x", { method: "DELETE" }), ctx("s2"));
    expect(d.status).toBe(200);
    expect(st.calls).toEqual([["resume", actor, "s1"], ["discard", actor, "s2"]]);
  });
  it("maps each refusal", async () => {
    for (const [err, code] of [[new NotRebuildingError(), 409], [new FirstRunOpenError(), 409], [new SessionEndedError(), 401], [new NotServerAdminError(), 403]] as const) {
      st.fail = err;
      expect((await RESUME(new Request("http://x", { method: "POST" }), ctx("s1"))).status).toBe(code);
      expect((await DISCARD(new Request("http://x", { method: "DELETE" }), ctx("s1"))).status).toBe(code);
    }
  });
});

describe("card #686: the manage page offers the rebuild to server administrators", () => {
  it("a rebuild form (file, passphrase, key file) and, per unfinished schedule, Resume and a confirmed Discard", async () => {
    const { readFileSync } = await import("node:fs");
    // Card #719: the rebuild moved to the companies page's server tools. Card #733: on /admin/server.
    const ui = readFileSync("src/app/admin/companies-view.tsx", "utf8");
    expect(ui).toMatch(/\{view === "server" && isServerAdmin && \(\s*<Section title="Server tools"/);
    expect(ui).toMatch(/upload\("\/api\/dir\/rebuild", f\)/);
    expect(ui).toMatch(/name="keyfile"/);
    expect(ui).toMatch(/rebuilding\.map/);
    expect(ui).toMatch(/post\(`\/api\/dir\/rebuild\/\$\{[^}]+\}\/resume`, \{\}\)/);
    expect(ui).toMatch(/window\.confirm\([^)]*\)[^;]*post\(`\/api\/dir\/rebuild\/\$\{[^}]+\}`, \{\}, true, "DELETE"\)/);
    const load = readFileSync("src/app/admin/load.ts", "utf8");
    expect(load).toMatch(/manageOverview\(r\.loginId, \{ serverAdmin: r\.isServerAdmin \}\)/);
    const page = readFileSync("src/app/admin/server/page.tsx", "utf8");
    expect(page).toMatch(/if \(!isServerAdmin\) notFound\(\);/);
    expect(page).toMatch(/rebuilding=\{o\.rebuilding\}/);
  });
});

describe("card #694: unfinished schedules show right after a rebuild", () => {
  it("the page re-reads its data after a rebuild answer (router.refresh), so the list below has the new unfinished rows", async () => {
    const { readFileSync } = await import("node:fs");
    const ui = readFileSync("src/app/admin/companies-view.tsx", "utf8");
    expect(ui).toMatch(/import \{ useRouter \} from "next\/navigation";/);
    expect(ui).toMatch(/const r = await req\.upload\("\/api\/dir\/rebuild", f\);\s*if \(r\) \{ setRebuilt\(r as unknown as Rebuilt\); router\.refresh\(\); \}/);
  });
});

