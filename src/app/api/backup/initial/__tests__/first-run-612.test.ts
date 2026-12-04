import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "@/lib/__tests__/pg-harness";

// Card #612 S3a (C1): first-run setup through the REAL route handlers, on a REAL Postgres (a
// private embedded server; never the live database), with no schedule address (it is a
// directory route). It fills the first schedule, and is open only while that is the one ready
// schedule and it is empty.

const SB = "sbbbbbbbbbbbbbbbbbbbbbbbb";
let pg: TestPg;
let dir: string;
let savedDir: string | undefined;
type M = {
  route: typeof import("../route");
  sched: typeof import("@/lib/directory/schedules");
  ctx: typeof import("@/lib/schedule-context");
  svc: typeof import("@/lib/backup/service");
  prisma: typeof import("@/lib/prisma");
  dirClient: typeof import("@/lib/directory/client");
};
let m: M;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

beforeAll(async () => {
  pg = await startTestPg(["public", "s_b"]);
  dir = mkdtempSync(path.join(tmpdir(), "yosched-firstrun-"));
  savedDir = process.env.YOSCHED_BACKUP_DIR;
  process.env.YOSCHED_BACKUP_DIR = dir;
  m = {
    route: await import("../route"),
    sched: await import("@/lib/directory/schedules"),
    ctx: await import("@/lib/schedule-context"),
    svc: await import("@/lib/backup/service"),
    prisma: await import("@/lib/prisma"),
    dirClient: await import("@/lib/directory/client"),
  };
  m.sched.setScheduleLoaderForTests(null); // the real directory
  m.ctx.setDefaultScheduleForTests(null); // no address → no schedule
}, 180_000);

afterAll(async () => {
  await m?.prisma.disconnectAll();
  await m?.dirClient.closeDirPrisma();
  m?.sched.setScheduleLoaderForTests(async () => [{ id: "smain0000000000000000000", companyId: "cmain0000000000000000000", companySlug: "main", slug: "main", name: "Main", schemaName: "public", status: "ready" }]);
  m?.ctx.setDefaultScheduleForTests({ id: "smain0000000000000000000", schemaName: "public" });
  if (savedDir === undefined) delete process.env.YOSCHED_BACKUP_DIR; else process.env.YOSCHED_BACKUP_DIR = savedDir;
  rmSync(dir, { recursive: true, force: true });
  await pg?.stop();
}, 60_000);

beforeEach(async () => {
  await q(`SET session_replication_role = replica;
    DELETE FROM public.users; DELETE FROM public.groups; DELETE FROM yosched_dir.logins; DELETE FROM yosched_dir.schedules WHERE id = '${SB}';
    SET session_replication_role = origin;`);
  rmSync(path.join(dir, "setup-code"), { force: true });
});

const get = () => m.route.GET();
const post = (code: string | null, body?: FormData, ip = "192.0.2.1") => m.route.POST(new Request("http://x/api/backup/initial", {
  method: "POST", body: body ?? new FormData(), headers: { "x-forwarded-for": ip, ...(code ? { "x-setup-code": code } : {}) },
}));
const PASS = "correct horse battery staple";
const upload = (bytes: Buffer) => { const fd = new FormData(); fd.set("file", new Blob([new Uint8Array(bytes)]), "f.yosched-backup"); fd.set("passphrase", PASS); return fd; };

/** A set-up server's two backups (logins, then the first schedule), then the server emptied. */
async function backupsOfASetUpServer(): Promise<{ logins: Buffer; schedule: Buffer }> {
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('la', 'user-1@example.com', 'A', 'h', true, now())`);
  await q(`INSERT INTO public.groups (id, name, permissions, level, "updatedAt") VALUES ('g1', 'Admins', ARRAY['users:view','users:edit'], 3, now())`);
  await q(`INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('u1', 'A', 'g1', 'la', true, now())`);
  await q(`INSERT INTO public.scheduling_preferences (id) VALUES ('default') ON CONFLICT (id) DO NOTHING`);
  const logins = (await m.svc.createDirectoryBackup(PASS)).bytes;
  const schedule = (await m.ctx.runInScheduleId("smain0000000000000000000", () => m.svc.createBackup(PASS))).bytes;
  await q(`SET session_replication_role = replica; DELETE FROM public.users; DELETE FROM public.groups; DELETE FROM yosched_dir.logins; SET session_replication_role = origin;`);
  return { logins, schedule };
}
const secondReady = () => q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ($1, 'cmain0000000000000000000', 'b', 'B', 's_b', 'ready', now())`, [SB]);

describe("card #612 S3a: first-run setup is a directory route that fills the first schedule", () => {
  it("open with no address while the first schedule is the one ready schedule and empty; the code is written beside its backups", async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ available: true });
    expect(existsSync(path.join(dir, "setup-code"))).toBe(true);
  });

  it("a second ready schedule closes it at once (GET and POST 404, no code written)", async () => {
    await get(); // fill the 5-second schedule cache with the one-schedule list
    await secondReady();
    rmSync(path.join(dir, "setup-code"), { force: true });
    expect((await get()).status).toBe(404);
    expect(existsSync(path.join(dir, "setup-code"))).toBe(false);
    expect((await post("anything")).status).toBe(404);
  });

  it("a first schedule with users is set up: 404", async () => {
    await q(`INSERT INTO public.groups (id, name, permissions, "updatedAt") VALUES ('g1', 'Staff', ARRAY['schedule:view'], now())`);
    await q(`INSERT INTO public.users (id, name, "groupId", "updatedAt") VALUES ('u1', 'One', 'g1', now())`);
    expect((await get()).status).toBe(404);
    expect((await post("anything")).status).toBe(404);
  });

  it("open, but a wrong code is refused (403)", async () => {
    await get();
    expect((await post("not-the-code")).status).toBe(403);
  });

  it("C1: the whole first run through the route, no address: logins file, still open, schedule file, then closed and the code gone", async () => {
    const files = await backupsOfASetUpServer();
    expect((await get()).status).toBe(200);
    const code = readFileSync(path.join(dir, "setup-code"), "utf8").trim();
    const r1 = await post(code, upload(files.logins), "192.0.2.11");
    expect(r1.status, await r1.clone().text()).toBe(200);
    expect(await r1.json()).toMatchObject({ kind: "directory" });
    expect((await get()).status).toBe(200);
    const r2 = await post(code, upload(files.schedule), "192.0.2.11");
    expect(r2.status, await r2.clone().text()).toBe(200);
    expect(await r2.json()).toMatchObject({ kind: "schedule" });
    expect((await get()).status).toBe(404);
    expect(existsSync(path.join(dir, "setup-code"))).toBe(false);
    expect((await q(`SELECT "loginId" FROM public.users WHERE id = 'u1'`)).rows[0]?.loginId).toBe("la");
    // The signed-in logins replace through the real directory client (its server-admin check
    // returns void: Prisma must run it without reading a row back).
    const r3 = await m.svc.restoreDirectory(files.logins, PASS, null, "la");
    expect(r3).toMatchObject({ logins: 1 });
  });

  it("C3: recovery from a legacy schedule file (made before the settings moved) that requires two-factor ends stricter", async () => {
    const files = await backupsOfASetUpServer();
    const { decodeBackup, encodeBackup } = await import("@/lib/backup/format");
    const { SERVER_SETTINGS_MIGRATION } = await import("@/lib/backup/server-settings-restore");
    const p = await decodeBackup(files.schedule, PASS) as { migrations: string[]; tables: Record<string, Record<string, unknown>[]> };
    p.migrations = p.migrations.filter((x) => x !== SERVER_SETTINGS_MIGRATION);
    p.tables.scheduling_preferences[0].requireTotp = true;
    p.tables.scheduling_preferences[0].deviceTrustDays = 5;
    const legacy = await encodeBackup(p, PASS);
    await q(`UPDATE yosched_dir.server_settings SET "requireTotp" = false, "deviceTrustDays" = 30`);
    await get();
    const code = readFileSync(path.join(dir, "setup-code"), "utf8").trim();
    expect((await post(code, upload(files.logins), "192.0.2.12")).status).toBe(200);
    const r = await post(code, upload(legacy), "192.0.2.12");
    expect(r.status, await r.clone().text()).toBe(200);
    expect((await q(`SELECT "requireTotp", "deviceTrustDays" FROM yosched_dir.server_settings`)).rows[0]).toEqual({ requireTotp: true, deviceTrustDays: 5 });
    expect((await q(`SELECT "requireTotp", "deviceTrustDays" FROM public.scheduling_preferences`)).rows[0]).toEqual({ requireTotp: true, deviceTrustDays: 5 });
  });

  it("the logins phase restores through the route (no address); the code stays for the schedule phase", async () => {
    // A logins backup made on this server, then the directory emptied: a fresh install.
    await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES ('la', 'user-1@example.com', 'A', 'h', true, now())`);
    const { bytes } = await m.svc.createDirectoryBackup("correct horse battery staple");
    await q(`SET session_replication_role = replica; DELETE FROM yosched_dir.logins; SET session_replication_role = origin;`);
    await get();
    const code = readFileSync(path.join(dir, "setup-code"), "utf8");
    expect(code.length).toBeGreaterThan(0);
    const fd = new FormData();
    fd.set("file", new Blob([new Uint8Array(bytes)]), "logins.yosched-backup");
    fd.set("passphrase", "correct horse battery staple");
    const res = await post(code.trim(), fd);
    expect(res.status, await res.clone().text()).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, kind: "directory", counts: { logins: 1 } });
    expect((await q(`SELECT count(*)::int AS n FROM yosched_dir.logins`)).rows[0].n).toBe(1);
    expect(existsSync(path.join(dir, "setup-code"))).toBe(true);
  });
});
