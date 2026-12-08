import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import type { DirectoryPayload } from "../backup/directory";

// Card #753 slice A: the server's own name, permanent id and automatic backup, tied to no company or
// schedule. Two private embedded Postgres servers, one after the other (never the live database): the
// server itself, and a fresh one recovered from its server backup at first run.

let pg: TestPg;
let root: string;
const savedDir = process.env.YOSCHED_BACKUP_DIR;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const PASS = "a long enough passphrase";
const T = 60_000;

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}
const ident = async () => (await q(`SELECT "serverId", "serverName" FROM yosched_dir.server_settings WHERE id = 'default'`)).rows[0] as { serverId: string; serverName: string };
const settingsRow = async () => (await q(`SELECT * FROM yosched_dir.server_backup_settings WHERE id = 'default'`)).rows[0];
const logins = () => path.join(root, "directory");

async function stopServer() {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  const { forgetScheduleList } = await import("@/lib/directory/schedules");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
  forgetScheduleList();
}

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), "ys-server-753-"));
  process.env.YOSCHED_BACKUP_DIR = root;
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit','data:backup'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now()),
    ('luser', 'user-2@example.com', 'Someone', 'hash-2', false, now())`);
  // The first schedule's backup settings and zone as the older build left them.
  await q(`INSERT INTO public.backup_settings (id, "autoTime", "keepDaily", "keepWeekly", "keepMonthly", "keepSafety", "updatedAt") VALUES ('default', '03:30', 5, 2, 1, 3, now())`);
  await q(`DELETE FROM public.scheduling_preferences`);
  await q(`INSERT INTO public.scheduling_preferences (id, "timeZone") VALUES ('pref1', 'America/Chicago')`);
  await q(`INSERT INTO public.backup_status (id, "lastAutoSuccessAt", "lastAutoAttemptAt", "updatedAt") VALUES ('default', '2020-01-01T00:00:00Z', '2020-01-01T00:00:00Z', now())`);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
}, 180_000);

afterAll(async () => {
  await stopServer();
  if (savedDir === undefined) delete process.env.YOSCHED_BACKUP_DIR; else process.env.YOSCHED_BACKUP_DIR = savedDir;
  rmSync(root, { recursive: true, force: true });
});

describe("the server's own settings and backup", () => {
  it("every install has a permanent id and a name", async () => {
    const r = await ident();
    expect(r.serverId).toMatch(/^[a-z0-9]{24}$/);
    expect(r.serverName).toBe("YoSched server");
  }, T);

  it("starts from the first schedule's backup settings as they are when the new build first reads them, once", async () => {
    expect(await settingsRow()).toBeUndefined(); // the migration leaves it empty (an older build may still change them)
    const { readServerAutoState } = await import("../backup/server-auto");
    const s = await readServerAutoState();
    expect(s.settings).toMatchObject({ autoTime: "03:30", keepDaily: 5, keepWeekly: 2, keepMonthly: 1, keepSafety: 3, autoEnabled: false });
    expect(s.zone).toBe("America/Chicago");
    expect(s.status.lastAutoSuccessAt?.toISOString()).toBe("2020-01-01T00:00:00.000Z");
    // Seeded once: a later change to the first schedule's settings no longer reaches the server's.
    await q(`UPDATE public.backup_settings SET "autoTime" = '04:00', "keepSafety" = 9`);
    await q(`UPDATE public.scheduling_preferences SET "timeZone" = 'Europe/Paris'`);
    const again = await readServerAutoState();
    expect(again.settings.autoTime).toBe("03:30");
    expect(again.settings.keepSafety).toBe(3);
    expect(again.zone).toBe("America/Chicago");
  }, T);

  it("once made, the server's rows are read without touching the first schedule's tables (review W1)", async () => {
    const { readServerAutoState } = await import("../backup/server-auto");
    await readServerAutoState();
    await q("BEGIN");
    await q(`LOCK TABLE public.backup_settings, public.scheduling_preferences, public.backup_status IN ACCESS EXCLUSIVE MODE`);
    try {
      const r = await Promise.race([readServerAutoState().then(() => "read"), new Promise((res) => setTimeout(() => res("waited"), 3000))]);
      expect(r).toBe("read");
    } finally { await q("ROLLBACK"); }
  }, T);

  it("a page opened before another change of the server's backup settings is refused (409) and changes nothing (review W2)", async () => {
    const { saveServerAutoSettings, readServerAutoState, getServerAutoView } = await import("../backup/server-auto");
    const { AutoConflictError } = await import("../backup/auto-service");
    const zone = (await readServerAutoState()).storedZone;
    const before = (await getServerAutoView()).version;
    expect(typeof before).toBe("string");
    const a = { autoTime: "03:30", keepDaily: 9, keepWeekly: 2, keepMonthly: 1, keepSafety: 3 };
    await saveServerAutoSettings(await actor(), a, zone, zone, before);
    const after = (await getServerAutoView()).version;
    expect(after).not.toBe(before);
    // The other tab still shows the old version: its save is refused, the newer keep count stays.
    await expect(saveServerAutoSettings(await actor(), { ...a, keepDaily: 4 }, zone, zone, before)).rejects.toBeInstanceOf(AutoConflictError);
    // A page from before this check (no version) is refused too, and reloads.
    await expect(saveServerAutoSettings(await actor(), { ...a, keepDaily: 4 }, zone, zone, undefined)).rejects.toBeInstanceOf(AutoConflictError);
    expect((await readServerAutoState()).settings.keepDaily).toBe(9);
    await saveServerAutoSettings(await actor(), { ...a, keepDaily: 5 }, zone, zone, after);
    expect((await readServerAutoState()).settings.keepDaily).toBe(5);
  }, T);

  it("a change rechecks the session and the server-administrator role, and refuses a stale time zone", async () => {
    const { saveServerAutoSettings, readServerAutoState, setServerName, getServerAutoView: svcView } = await import("../backup/server-auto");
    const { NotServerAdminError, SessionEndedError } = await import("@/lib/directory/dir-write");
    const { AutoConflictError } = await import("../backup/auto-service");
    const ver = async () => (await svcView()).version;
    const v = { autoTime: "05:00", keepDaily: 1, keepWeekly: 0, keepMonthly: 0, keepSafety: 3 };
    await expect(saveServerAutoSettings(await actor("luser"), v, "America/Chicago", "America/Chicago", await ver())).rejects.toBeInstanceOf(NotServerAdminError);
    await expect(saveServerAutoSettings({ ...(await actor()), sv: 999 }, v, "America/Chicago", "America/Chicago", await ver())).rejects.toBeInstanceOf(SessionEndedError);
    await expect(saveServerAutoSettings(await actor(), v, "UTC", "America/Chicago", await ver())).rejects.toBeInstanceOf(AutoConflictError);
    await expect(saveServerAutoSettings(await actor(), v, "America/Chicago", "Not/AZone", await ver())).rejects.toThrow(/time zone/);
    await expect(setServerName(await actor("luser"), "Mine")).rejects.toBeInstanceOf(NotServerAdminError);
    await expect(setServerName(await actor(), "   ")).rejects.toThrow(/name/);
    expect((await readServerAutoState()).settings.autoTime).toBe("03:30");
    await saveServerAutoSettings(await actor(), v, "America/Chicago", "UTC", await ver());
    const s = await readServerAutoState();
    expect(s.settings).toMatchObject(v);
    expect(s.zone).toBe("UTC");
    await setServerName(await actor(), "  Main server ");
    expect((await ident()).serverName).toBe("Main server");
  }, T);

  it("a key made and proved here locks the server's automatic backup: one file in the logins folder, format 8, naming this server; the server's retention keeps the newest", async () => {
    const svc = await import("../backup/server-auto");
    const { runAutoBackup } = await import("../backup/auto-job");
    const { autoFileName } = await import("../backup/auto");
    const { decodeBackup } = await import("../backup/format");
    const { keyFile } = await svc.createServerPendingKey(await actor(), PASS);
    await expect(svc.createServerPendingKey(await actor("luser"), PASS)).rejects.toThrow();
    await svc.verifyServerPendingKey(await actor(), keyFile, PASS);
    expect((await settingsRow()).autoEnabled).toBe(true);
    // Card #796: checking the key switched it on, a person's choice: recorded; so is every later switch.
    const chosen = (await settingsRow()).autoChosenAt as Date;
    expect(chosen).toBeInstanceOf(Date);
    await q(`UPDATE yosched_dir.server_backup_settings SET "autoChosenAt" = NULL`);
    await svc.setServerAutoEnabled(await actor(), true);
    expect((await settingsRow()).autoChosenAt).toBeInstanceOf(Date);
    mkdirSync(logins(), { recursive: true });
    const old = [autoFileName(new Date("2021-01-01T00:00:00Z")), autoFileName(new Date("2021-02-01T00:00:00Z"))];
    for (const n of old) writeFileSync(path.join(logins(), n), "old");
    const before = readdirSync(root).filter((n) => n.startsWith("YoSched auto "));

    expect(await runAutoBackup(svc.serverJobDeps())).toBe("ok");

    const autos = readdirSync(logins()).filter((n) => n.startsWith("YoSched auto "));
    expect(autos).toHaveLength(1); // keep 1 daily, 0 weekly, 0 monthly: only the file just made
    expect(old).not.toContain(autos[0]);
    expect(readdirSync(root).filter((n) => n.startsWith("YoSched auto "))).toEqual(before); // never the first schedule's folder
    // Card #753 E1: the automatic file is the server file; its directory part is the logins backup as before.
    const file = (await decodeBackup(readFileSync(path.join(logins(), autos[0])), PASS, { keyFile })) as { kind: string; directory: DirectoryPayload; companies: unknown[] };
    expect(file.kind).toBe("server-backup");
    expect(file.companies.length).toBeGreaterThan(0);
    const p = file.directory;
    expect(p.kind).toBe("directory");
    expect(p.format).toBe(11); // card #796: with the company backup part; card #613 slice 2: 10 adds the other servers
    const me = await ident();
    expect(p.server).toMatchObject({ id: me.serverId, name: "Main server", backup: { keepDaily: 1, timeZone: "UTC", autoEnabled: true } });
    expect(JSON.stringify(p.server)).not.toMatch(/pending/);
    const status = (await q(`SELECT "lastAutoSuccessAt", "lastAutoError" FROM yosched_dir.server_backup_status`)).rows[0];
    expect(status.lastAutoSuccessAt).not.toBeNull();
    expect(status.lastAutoError).toBeNull();
  }, T);

  it("a logins restore brings back the name and backup settings, keeps this server's id, and its safety copy undoes it; the server's keep count prunes the safety copies", async () => {
    const svc = await import("../backup/service");
    const server = await import("../backup/server-auto");
    const { validateDirectoryPayload } = await import("../backup/directory");
    const { encodeBackup, decodeBackup } = await import("../backup/format");
    // Card #796: a company's backup key and settings ride the file too, and the restore puts them back whole.
    const co = (await q(`SELECT id FROM yosched_dir.companies WHERE status = 'active' ORDER BY id LIMIT 1`)).rows[0].id as string;
    await q(`INSERT INTO yosched_dir.company_backup_keys ("companyId", "publicKey", "keyId", "keyCreatedAt", "verifiedAt") VALUES ($1, 'PUB', '0123456789abcdef', '2026-12-01 01:00:00', '2026-12-02 01:00:00')`, [co]);
    await q(`INSERT INTO yosched_dir.company_backup_settings ("companyId", "autoEnabled", "autoChosenAt", "keepDaily") VALUES ($1, false, '2026-12-03 01:00:00', 5)`, [co]);
    const file = await svc.directoryPayload();
    expect(file.format).toBe(11); // card #796; card #613 slice 2: 10
    expect(file.companyBackup).toEqual({
      keys: [{ companyId: co, publicKey: "PUB", keyId: "0123456789abcdef", keyCreatedAt: "2026-12-01T01:00:00.000Z", verifiedAt: "2026-12-02T01:00:00.000Z" }],
      settings: [{ companyId: co, autoEnabled: false, autoChosenAt: "2026-12-03T01:00:00.000Z", autoTime: null, timeZone: null, keepDaily: 5, keepWeekly: 4, keepMonthly: 12 }],
    });
    await q(`DELETE FROM yosched_dir.company_backup_keys`);
    await q(`UPDATE yosched_dir.company_backup_settings SET "autoEnabled" = true, "autoChosenAt" = NULL, "keepDaily" = 9`);
    expect(() => validateDirectoryPayload(structuredClone(file), file.migrations)).not.toThrow();
    const me = await ident();
    file.server!.id = "a".repeat(24); // another server's id: a restore never takes it
    await server.setServerName(await actor(), "Renamed");
    await server.saveServerAutoSettings(await actor(), { autoTime: "06:00", keepDaily: 2, keepWeekly: 0, keepMonthly: 0, keepSafety: 1 }, "UTC", "UTC", (await server.getServerAutoView()).version);
    for (const d of ["01", "02", "03", "04"]) writeFileSync(path.join(logins(), `pre-restore-2020-01-${d}T00-00-00-000Z.yosched-backup`), "old");

    const r = await svc.restoreDirectory(await encodeBackup(file, PASS), PASS, null, await actor());

    expect(await ident()).toEqual({ serverId: me.serverId, serverName: "Main server" });
    expect(await settingsRow()).toMatchObject({ autoTime: "05:00", keepDaily: 1, keepSafety: 3, timeZone: "UTC", pendingKeyId: null });
    expect((await svc.directoryPayload()).companyBackup).toEqual(file.companyBackup); // card #796
    // Card #796 review #5291: a company the file lists with no key and no settings has none after the restore.
    const empty = structuredClone(file); empty.companyBackup = { keys: [], settings: [] };
    await svc.restoreDirectory(await encodeBackup(empty, PASS), PASS, null, await actor());
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.company_backup_keys WHERE "companyId" = $1`, [co])).rows[0].n).toBe(0);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.company_backup_settings WHERE "companyId" = $1`, [co])).rows[0].n).toBe(0);
    const safety = readdirSync(logins()).filter((n) => n.startsWith("pre-restore-"));
    expect(safety).toHaveLength(3); // the restored keep count (3), the copy just made included
    expect(safety).toContain(r.safetyFile);
    const undo = (await decodeBackup(readFileSync(path.join(logins(), r.safetyFile)), PASS)) as DirectoryPayload;
    expect(undo.server).toMatchObject({ id: me.serverId, name: "Renamed", backup: { autoTime: "06:00", keepSafety: 1 } });
    await svc.restoreDirectory(await encodeBackup(undo, PASS), PASS, null, await actor());
    expect((await ident()).serverName).toBe("Renamed");
    expect((await settingsRow()).autoTime).toBe("06:00");
  }, T);

  it("an older logins backup (no server part) restores and leaves the server's name and settings alone", async () => {
    const svc = await import("../backup/service");
    const { encodeBackup } = await import("../backup/format");
    const file = await svc.directoryPayload();
    const older = structuredClone(file) as Partial<DirectoryPayload> & { format: number };
    delete older.server; delete older.companyBackup; delete older.otherServers; delete older.companyMoves; // card #796
    older.format = 7;
    await q(`UPDATE yosched_dir.server_settings SET "serverName" = 'Kept'`);
    await q(`UPDATE yosched_dir.server_backup_settings SET "autoTime" = '07:15'`);
    await svc.restoreDirectory(await encodeBackup(older, PASS), PASS, null, await actor());
    expect((await ident()).serverName).toBe("Kept");
    expect((await settingsRow()).autoTime).toBe("07:15");
  }, T);

  it("a logins restore by a session that has ended, or by someone no longer a server administrator, changes nothing", async () => {
    const svc = await import("../backup/service");
    const { encodeBackup } = await import("../backup/format");
    const { SessionEndedError, NotServerAdminError } = await import("@/lib/directory/dir-write");
    const file = await svc.directoryPayload();
    file.server!.name = "Should not land";
    const bytes = await encodeBackup(file, PASS);
    await expect(svc.restoreDirectory(bytes, PASS, null, { ...(await actor()), sv: 999 })).rejects.toBeInstanceOf(SessionEndedError);
    await expect(svc.restoreDirectory(bytes, PASS, null, await actor("luser"))).rejects.toBeInstanceOf(NotServerAdminError);
    expect((await ident()).serverName).toBe("Kept");
  }, T);

  it("a first-run restore of the server backup on a fresh install takes the file's id, name and backup settings", async () => {
    const svc = await import("../backup/service");
    const { encodeBackup } = await import("../backup/format");
    const file = await svc.directoryPayload();
    const old = await ident();
    const bytes = await encodeBackup(file, PASS);
    await stopServer();
    pg = await startTestPg(["public"], ["public"]);
    await q(`SET search_path = public`);
    const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
    setScheduleLoaderForTests(null);
    const fresh = await ident();
    expect(fresh.serverId).not.toBe(old.serverId);
    const r = await svc.restoreFirstRun(bytes, PASS, null);
    expect(r.kind).toBe("directory");
    expect(await ident()).toEqual(old);
    expect(await settingsRow()).toMatchObject({ autoTime: "07:15", keepSafety: 1, timeZone: "UTC", autoEnabled: true }); // as the undo above left them
    const next = await svc.directoryPayload();
    expect(next.server!.id).toBe(old.serverId);
  }, 180_000);
});
