import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdirSync, mkdtempSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #796 S4b: the company page lists the files in the company's own backup folder (backups/companies/<id>/) and
// downloads each one, for the company's administrators and the server administrators while the company is in use.
// Who may is decided before the folder is touched. A name is served only when the folder's own listing holds it, as a
// regular file (never a symlink, a folder or a .partial file). On a REAL Postgres (a private embedded server; never
// the live one), through the real routes.

const st = vi.hoisted(() => ({ who: { loginId: "ladmin", isServerAdmin: true } as { loginId: string; isServerAdmin: boolean } }));
vi.mock("@/lib/auth-guard", () => ({
  getDirectorySession: async (opts: { serverAdmin?: boolean } = {}) => {
    const who = st.who;
    if (!who.loginId) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }), session: null };
    if (opts.serverAdmin && !who.isServerAdmin) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }), session: null };
    const { getDirEpoch } = await import("@/lib/directory/logins");
    const sv = (await pg.admin.query(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [who.loginId])).rows[0].sessionVersion as number;
    return { error: null, session: { user: { id: who.loginId } }, loginId: who.loginId, isServerAdmin: who.isServerAdmin,
      actor: { loginId: who.loginId, sv, ep: await getDirEpoch() } };
  },
}));

let pg: TestPg;
let ROOT: string;
let MAIN: string;
const OTHER = "co-other-796f";
const GONE = "co-gone-796f";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { st.who = { loginId, isServerAdmin }; };

const OLD = "YoSched auto 2026-12-01 0100 UTC.yosched-backup";
const NEW = "YoSched auto 2026-12-02 0100 UTC.yosched-backup";

beforeAll(async () => {
  ROOT = mkdtempSync(path.join(tmpdir(), "yosched-796s4b-"));
  process.env.YOSCHED_BACKUP_DIR = ROOT;
  pg = await startTestPg(["public"]);
  ({ companyId: MAIN } = (await q(`SELECT "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0]);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "updatedAt") VALUES ($1, 'other796f', 'Other', now())`, [OTHER]);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "deletedAt", "updatedAt") VALUES ($1, 'gone796f', 'Gone', now(), now())`, [GONE]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now()),
    ('lca', 'user-3@example.com', 'Company Admin', false, now()),
    ('lother', 'user-6@example.com', 'Other Admin', false, now()),
    ('lplain', 'user-7@example.com', 'Plain Person', false, now())`);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca'), ($2, 'lother'), ($3, 'lca')`, [MAIN, OTHER, GONE]);

  // The company's folder: two automatic files, and what is never listed or served.
  const dir = path.join(ROOT, "companies", MAIN);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, OLD), Buffer.from("old file bytes"));
  writeFileSync(path.join(dir, NEW), Buffer.from("the newer file's bytes"));
  utimesSync(path.join(dir, OLD), new Date("2026-12-01T01:00:00Z"), new Date("2026-12-01T01:00:00Z"));
  utimesSync(path.join(dir, NEW), new Date("2026-12-02T01:00:00Z"), new Date("2026-12-02T01:00:00Z"));
  writeFileSync(path.join(dir, `${NEW}.partial`), "half");
  writeFileSync(path.join(dir, "notes.txt"), "not a backup");
  mkdirSync(path.join(dir, "folder.yosched-backup"));
  writeFileSync(path.join(ROOT, "secret.yosched-backup"), "outside the folder");
  symlinkSync(path.join(ROOT, "secret.yosched-backup"), path.join(dir, "link.yosched-backup"));
  // Another company's folder, never reachable from this one's address.
  mkdirSync(path.join(ROOT, "companies", OTHER), { recursive: true });
  writeFileSync(path.join(ROOT, "companies", OTHER, OLD), "other company's file");
}, 240_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

async function list(companyId: string | null = MAIN) {
  const { GET } = await import("@/app/api/dir/companies/backup-auto/files/route");
  const qs = companyId === null ? "" : `?companyId=${encodeURIComponent(companyId)}`;
  return GET(new Request(`http://t/api/dir/companies/backup-auto/files${qs}`));
}
async function download(name: string | null, companyId: string = MAIN) {
  const { GET } = await import("@/app/api/dir/companies/backup-auto/file/route");
  const qs = `?companyId=${encodeURIComponent(companyId)}${name === null ? "" : `&name=${encodeURIComponent(name)}`}`;
  return GET(new Request(`http://t/api/dir/companies/backup-auto/file${qs}`));
}

describe("card #796 S4b: the company's saved backup files", () => {
  it("lists the folder's backup files, newest first (no partials, folders, other files or symlinks), and downloads each as it is", async () => {
    as("lca");
    const res = await list();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = await res.json();
    expect(body.files.map((f: { name: string }) => f.name)).toEqual([NEW, OLD]);
    expect(body.files[0]).toEqual({ name: NEW, bytes: Buffer.byteLength("the newer file's bytes"), modifiedAt: "2026-12-02T01:00:00.000Z" });

    const d = await download(OLD);
    expect(d.status).toBe(200);
    expect(d.headers.get("cache-control")).toBe("no-store");
    expect(d.headers.get("content-type")).toBe("application/octet-stream");
    expect(d.headers.get("x-content-type-options")).toBe("nosniff");
    expect(d.headers.get("content-length")).toBe(String(Buffer.byteLength("old file bytes")));
    expect(d.headers.get("content-disposition")).toContain(`attachment; filename="${OLD}"`);
    expect(Buffer.from(await d.arrayBuffer()).toString()).toBe("old file bytes");

    as("ladmin", true); // a server administrator too
    expect((await (await list()).json()).files).toHaveLength(2);
    expect((await download(NEW)).status).toBe(200);
  });

  it("a name the folder does not list is not served: a symlink, a partial, a folder, a path, another file", async () => {
    as("lca");
    for (const name of ["link.yosched-backup", `${NEW}.partial`, "folder.yosched-backup", "notes.txt", `../${OTHER}/${OLD}`, "../../secret.yosched-backup", "missing.yosched-backup"]) {
      const r = await download(name);
      expect({ name, status: r.status }).toEqual({ name, status: 404 });
    }
    expect((await download(null)).status).toBe(400);
  });

  it("only the company's administrators and the server administrators, decided before the folder is read", async () => {
    // Another company's administrator: refused even for a name the folder lacks (403, not 404).
    as("lother");
    expect((await list()).status).toBe(403);
    expect((await download(OLD)).status).toBe(403);
    expect((await download("missing.yosched-backup")).status).toBe(403);
    as("lplain");
    expect((await list()).status).toBe(403);
    expect((await download(OLD)).status).toBe(403);
    as("");
    expect((await list()).status).toBe(401);
    expect((await download(OLD)).status).toBe(401);
    // The other company's own administrator reads only that company's folder.
    as("lother");
    const other = await (await list(OTHER)).json();
    expect(other.files.map((f: { name: string }) => f.name)).toEqual([OLD]);
    expect(Buffer.from(await (await download(OLD, OTHER)).arrayBuffer()).toString()).toBe("other company's file");
  });

  it("a deleted company is refused (410); an unknown or missing company is asked for (400)", async () => {
    as("lca");
    expect((await list(GONE)).status).toBe(410);
    expect((await download(OLD, GONE)).status).toBe(410);
    as("ladmin", true);
    expect((await list(GONE)).status).toBe(410);
    expect((await list("co-nobody")).status).toBe(400);
    expect((await list(null)).status).toBe(400);
    expect((await download(OLD, "co-nobody")).status).toBe(400);
  });

  it("a company with no folder yet lists none", async () => {
    as("ladmin", true);
    await q(`INSERT INTO yosched_dir.companies (id, slug, name, "updatedAt") VALUES ('co-empty-796f', 'empty796f', 'Empty', now())`);
    const r = await list("co-empty-796f");
    expect(r.status).toBe(200);
    expect((await r.json()).files).toEqual([]);
  });
});
