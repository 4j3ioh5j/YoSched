import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, utimesSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { NextResponse } from "next/server";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #727: a server administrator lists and downloads the saved backup files of a deleted or erased
// schedule. Only regular .yosched-backup files of the schedule's own folder; the name must be one the
// listing gives (never a path); a live schedule and the first schedule are refused. Real Postgres in a
// private temp server, a private temp backup folder; never live.

const who = vi.hoisted(() => ({ loginId: "ladmin", isServerAdmin: true }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/auth-guard", () => ({
  getDirectorySession: async (opts: { serverAdmin?: boolean } = {}) => {
    if (!who.loginId) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }), session: null };
    if (opts.serverAdmin && !who.isServerAdmin) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }), session: null };
    return { error: null, session: { user: { id: who.loginId } }, loginId: who.loginId, isServerAdmin: who.isServerAdmin,
      actor: { loginId: who.loginId, sv: 0, ep: 0 } };
  },
}));

let pg: TestPg;
let root: string;
let outside: string;
let FIRST: string;
const savedDir = process.env.YOSCHED_BACKUP_DIR;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { who.loginId = loginId; who.isServerAdmin = isServerAdmin; };

const CO = "c7270000000000000000000a";      // a live company
const CO_DEL = "c7270000000000000000000d";  // a deleted company
const LIVE = "s727live0000000000000000";
const DEL = "s727del00000000000000000";
const IN_DEL_CO = "s727inco0000000000000000";
const ERASED = "s727erased00000000000000";
const EMPTY = "s727empty000000000000000";   // deleted, no folder
const LINKED = "s727linked00000000000000";  // deleted, its folder is a symlink
const ALONE = "s727alone000000000000000";   // deleted on its own, before its company was deleted

const OLD = "YoSched auto 2026-11-30 0100 UTC.yosched-backup";
const NEW = "YoSched auto 2026-12-01 0100 UTC.yosched-backup";
const PRE = "pre-restore-20261201T020000Z.yosched-backup";
const bytesOf = (name: string) => Buffer.from(`backup bytes of ${name}\u0000ÿ`);
const folder = (id: string) => path.join(root, "schedules", id);
const put = (id: string, name: string, at: string) => {
  const f = path.join(folder(id), name);
  writeFileSync(f, bytesOf(name), { mode: 0o600 });
  utimesSync(f, new Date(at), new Date(at));
};

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  FIRST = (await q(`SELECT id FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0].id;
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now()), ('lstaff', 'user-2@example.com', 'Staff', false, now())`);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "updatedAt") VALUES ($1, 'co727', 'Co 727', now())`, [CO]);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, "deletedAt", "updatedAt") VALUES ($1, 'gone727', 'Gone 727', now(), now())`, [CO_DEL]);
  const sch = (id: string, companyId: string, slug: string, state: "live" | "deleted" | "erased") =>
    q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "deletedAt", "erasedAt", "updatedAt")
       VALUES ($1, $2, $3, $3, $4, $5, $6, $7, now())`,
      [id, companyId, slug, `s_${id}`, state === "erased" ? "erased" : "ready", state === "live" ? null : new Date(), state === "erased" ? new Date() : null]);
  await sch(LIVE, CO, "live", "live");
  await sch(DEL, CO, "del", "deleted");
  await sch(IN_DEL_CO, CO_DEL, "inco", "live"); // then deleted with its company (below)
  await sch(ERASED, CO, "erased", "erased");
  await sch(EMPTY, CO, "empty", "deleted");
  await sch(LINKED, CO, "linked", "deleted");
  await sch(ALONE, CO_DEL, "alone", "deleted");
  await q(`UPDATE yosched_dir.schedules SET "deletedWithCompany" = true, "deletedAt" = now() WHERE id = $1`, [IN_DEL_CO]);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);

  root = mkdtempSync(path.join(tmpdir(), "ys727-backups-"));
  outside = mkdtempSync(path.join(tmpdir(), "ys727-outside-"));
  process.env.YOSCHED_BACKUP_DIR = root;
  writeFileSync(path.join(outside, "secret.yosched-backup"), "outside bytes");
  writeFileSync(path.join(root, "root-file.yosched-backup"), "the first schedule's own file");
  for (const id of [LIVE, DEL, IN_DEL_CO, ERASED]) mkdirSync(folder(id), { recursive: true });
  put(LIVE, NEW, "2026-12-01T01:00:00Z");
  put(DEL, OLD, "2026-11-30T01:00:00Z");
  put(DEL, NEW, "2026-12-01T01:00:00Z");
  put(DEL, PRE, "2026-12-01T02:00:00Z");
  writeFileSync(path.join(folder(DEL), `${NEW}.partial`), "half written");
  writeFileSync(path.join(folder(DEL), "notes.txt"), "not a backup");
  mkdirSync(path.join(folder(DEL), "sub.yosched-backup"));
  symlinkSync(path.join(outside, "secret.yosched-backup"), path.join(folder(DEL), "link.yosched-backup"));
  put(IN_DEL_CO, NEW, "2026-12-01T01:00:00Z");
  put(ERASED, OLD, "2026-11-30T01:00:00Z");
  symlinkSync(outside, folder(LINKED));
}, 180_000);

afterAll(async () => {
  if (savedDir === undefined) delete process.env.YOSCHED_BACKUP_DIR; else process.env.YOSCHED_BACKUP_DIR = savedDir;
  if (root) rmSync(root, { recursive: true, force: true });
  if (outside) rmSync(outside, { recursive: true, force: true });
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

const statusOf = async (p: Promise<unknown>) => {
  try { await p; return 200; } catch (e) { return (e as { status?: number }).status ?? -1; }
};
const readAll = async (s: AsyncIterable<Buffer | Uint8Array> | ReadableStream<Uint8Array>) => {
  const parts: Buffer[] = [];
  for await (const c of s as AsyncIterable<Uint8Array>) parts.push(Buffer.from(c));
  return Buffer.concat(parts);
};

describe("card #727: savedBackupsOf lists a deleted or erased schedule's saved files", () => {
  it("a deleted schedule: only regular .yosched-backup files, newest first, with size and time", async () => {
    const { savedBackupsOf } = await import("@/lib/backup/saved-files");
    const files = await savedBackupsOf(DEL);
    expect(files.map((f) => f.name)).toEqual([PRE, NEW, OLD]);
    expect(files[0]).toEqual({ name: PRE, bytes: bytesOf(PRE).length, modifiedAt: "2026-12-01T02:00:00.000Z" });
  }, 60_000);

  it("a schedule inside a deleted company, and an erased schedule, list theirs", async () => {
    const { savedBackupsOf } = await import("@/lib/backup/saved-files");
    expect((await savedBackupsOf(IN_DEL_CO)).map((f) => f.name)).toEqual([NEW]);
    expect((await savedBackupsOf(ERASED)).map((f) => f.name)).toEqual([OLD]);
  }, 60_000);

  it("no folder, or a folder that is a symlink: an empty list", async () => {
    const { savedBackupsOf } = await import("@/lib/backup/saved-files");
    expect(await savedBackupsOf(EMPTY)).toEqual([]);
    expect(await savedBackupsOf(LINKED)).toEqual([]);
  }, 60_000);

  it("refuses a live schedule (409), the first schedule (409) and an unknown id (404)", async () => {
    const { savedBackupsOf } = await import("@/lib/backup/saved-files");
    expect(await statusOf(savedBackupsOf(LIVE))).toBe(409);
    expect(await statusOf(savedBackupsOf(FIRST))).toBe(409);
    expect(await statusOf(savedBackupsOf("s727nothere0000000000000"))).toBe(404);
    expect(await statusOf(savedBackupsOf("../.."))).toBe(404);
  }, 60_000);
});

describe("card #727: the Companies page's data", () => {
  it("a deleted company lists every one of its schedules for Backups, also one deleted earlier on its own; erased schedules are listed apart", async () => {
    const { manageOverview } = await import("@/lib/directory/manage-overview");
    const o = await manageOverview("ladmin", { serverAdmin: true });
    const co = o.deleted.find((d) => d.kind === "company" && d.id === CO_DEL)!;
    expect(co.schedules).toEqual(["inco"]); // Restore brings back only the one deleted with it
    expect(co.backupSchedules).toEqual([{ id: ALONE, name: "alone" }, { id: IN_DEL_CO, name: "inco" }]);
    expect(o.deleted.find((d) => d.id === DEL)?.backupSchedules).toEqual([]);
    expect(o.deleted.some((d) => d.id === ALONE)).toBe(false); // not a row of its own: its company is deleted
    expect(o.erased).toEqual([{ id: ERASED, name: "erased", companyName: "Co 727", erasedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) }]);
    expect((await manageOverview("lstaff")).erased).toEqual([]);
  }, 60_000);
});

describe("card #727: openSavedBackup opens only a listed name", () => {
  it("a listed name gives its exact bytes and size", async () => {
    const { openSavedBackup } = await import("@/lib/backup/saved-files");
    const f = await openSavedBackup(DEL, NEW);
    expect(f.bytes).toBe(bytesOf(NEW).length);
    expect(await readAll(f.stream)).toEqual(bytesOf(NEW));
  }, 60_000);

  it("a path, a .partial, a folder, a symlink, a non-backup or an unlisted name is 404", async () => {
    const { openSavedBackup } = await import("@/lib/backup/saved-files");
    for (const name of [`../${LIVE}/${NEW}`, "../../root-file.yosched-backup", "/etc/passwd", path.join(folder(DEL), NEW),
      `${NEW}.partial`, "sub.yosched-backup", "link.yosched-backup", "notes.txt", "YoSched auto 2020-01-01 0000 UTC.yosched-backup", ""]) {
      expect(await statusOf(openSavedBackup(DEL, name)), name).toBe(404);
    }
  }, 60_000);

  it("refuses a live schedule's file and the first schedule's", async () => {
    const { openSavedBackup } = await import("@/lib/backup/saved-files");
    expect(await statusOf(openSavedBackup(LIVE, NEW))).toBe(409);
    expect(await statusOf(openSavedBackup(FIRST, "root-file.yosched-backup"))).toBe(409);
  }, 60_000);
});

describe("card #727: the routes (server administrators only)", () => {
  const listUrl = (id: string) => `http://localhost/api/dir/schedules/backups?scheduleId=${encodeURIComponent(id)}`;
  const fileUrl = (id: string, name: string) => `http://localhost/api/dir/schedules/backups/file?scheduleId=${encodeURIComponent(id)}&name=${encodeURIComponent(name)}`;

  it("signed out 401, not a server administrator 403", async () => {
    const { GET: LIST } = await import("@/app/api/dir/schedules/backups/route");
    const { GET: FILE } = await import("@/app/api/dir/schedules/backups/file/route");
    as(""); expect((await LIST(new Request(listUrl(DEL)))).status).toBe(401);
    as(""); expect((await FILE(new Request(fileUrl(DEL, NEW)))).status).toBe(401);
    as("lstaff"); expect((await LIST(new Request(listUrl(DEL)))).status).toBe(403);
    as("lstaff"); expect((await FILE(new Request(fileUrl(DEL, NEW)))).status).toBe(403);
  }, 60_000);

  it("lists (200, no-store) and downloads the exact bytes as an attachment", async () => {
    const { GET: LIST } = await import("@/app/api/dir/schedules/backups/route");
    const { GET: FILE } = await import("@/app/api/dir/schedules/backups/file/route");
    as("ladmin", true);
    const l = await LIST(new Request(listUrl(DEL)));
    expect(l.status).toBe(200);
    expect(l.headers.get("cache-control")).toBe("no-store");
    expect((await l.json()).files.map((f: { name: string }) => f.name)).toEqual([PRE, NEW, OLD]);
    const f = await FILE(new Request(fileUrl(DEL, NEW)));
    expect(f.status).toBe(200);
    expect(f.headers.get("cache-control")).toBe("no-store");
    expect(f.headers.get("content-type")).toBe("application/octet-stream");
    expect(f.headers.get("content-length")).toBe(String(bytesOf(NEW).length));
    expect(f.headers.get("content-disposition")).toContain("attachment;");
    expect(f.headers.get("content-disposition")).toContain(`filename*=UTF-8''${encodeURIComponent(NEW)}`);
    expect(Buffer.from(await f.arrayBuffer())).toEqual(bytesOf(NEW));
  }, 60_000);

  it("an erased schedule's file downloads; bad input is refused without a file", async () => {
    const { GET: LIST } = await import("@/app/api/dir/schedules/backups/route");
    const { GET: FILE } = await import("@/app/api/dir/schedules/backups/file/route");
    as("ladmin", true);
    const f = await FILE(new Request(fileUrl(ERASED, OLD)));
    expect(f.status).toBe(200);
    expect(Buffer.from(await f.arrayBuffer())).toEqual(bytesOf(OLD));
    expect((await LIST(new Request("http://localhost/api/dir/schedules/backups"))).status).toBe(400);
    expect((await LIST(new Request(listUrl(LIVE)))).status).toBe(409);
    expect((await FILE(new Request(fileUrl(DEL, "link.yosched-backup")))).status).toBe(404);
    expect((await FILE(new Request(fileUrl(DEL, `../${LIVE}/${NEW}`)))).status).toBe(404);
    expect((await FILE(new Request(fileUrl(LIVE, NEW)))).status).toBe(409);
  }, 60_000);
});
