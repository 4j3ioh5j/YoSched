import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #796 S5b (code review #5328 follow-ups, and the Admin home of the plan):
// - a schedule nobody set a backup time for runs at the server's time in the server's zone;
// - "No automatic backup has succeeded for 2 days" counts from when the schedule or company was made, so a new one
//   is not stale before its first run;
// - the Admin home says when automatic backups wait for the server's key, lists the schedules whose automatic backup
//   is off without anyone having chosen it, and a server administrator turns each one on.
// On a REAL Postgres (a private embedded server; never the live one), the backups in a private folder.

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "cd".repeat(32);
  return { who: { loginId: "ladmin", isServerAdmin: true } as { loginId: string; isServerAdmin: boolean } };
});
vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => ({ error: null, loginId: st.who.loginId, actor: { loginId: st.who.loginId, sv: 0, ep: "e" } }),
  getDirectorySession: async (opts: { serverAdmin?: boolean } = {}) => {
    if (opts.serverAdmin && !st.who.isServerAdmin) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }), session: null };
    return { error: null, loginId: st.who.loginId, isServerAdmin: st.who.isServerAdmin, actor: { loginId: st.who.loginId, sv: 0, ep: "e" } };
  },
}));

let pg: TestPg;
let SID: string;
let MAIN: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { st.who = { loginId, isServerAdmin }; };
const setRow = (enabled: boolean, chosenAt: string | null, autoTime = "02:00") => q(`INSERT INTO public.backup_settings (id, "autoEnabled", "autoChosenAt", "autoTime", "updatedAt") VALUES ('default', $1, $2, $3, now())
  ON CONFLICT (id) DO UPDATE SET "autoEnabled" = EXCLUDED."autoEnabled", "autoChosenAt" = EXCLUDED."autoChosenAt", "autoTime" = EXCLUDED."autoTime"`, [enabled, chosenAt, autoTime]);
const row = async () => (await q(`SELECT "autoEnabled", "autoChosenAt", "autoTime" FROM public.backup_settings`)).rows[0] as { autoEnabled: boolean; autoChosenAt: Date | null; autoTime: string } | undefined;
/** The server's backup time and zone (Admin › Server). */
const serverTime = async (autoTime: string, timeZone: string | null) => {
  const { ensureServerBackupRows } = await import("@/lib/backup/server-rows");
  await ensureServerBackupRows();
  await q(`UPDATE yosched_dir.server_backup_settings SET "autoTime" = $1, "timeZone" = $2 WHERE id = 'default'`, [autoTime, timeZone]);
};
const scheduleZone = (zone: string | null) => q(`UPDATE public.scheduling_preferences SET "timeZone" = $1`, [zone]);

beforeAll(async () => {
  process.env.YOSCHED_BACKUP_DIR = mkdtempSync(path.join(tmpdir(), "yosched-796s5b-"));
  pg = await startTestPg(["public"]);
  ({ id: SID, companyId: MAIN } = (await q(`SELECT id, "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, 0, $1, now()),
    ('lsa', 'user-8@example.com', 'Schedule Admin', false, 0, $1, now())
    ON CONFLICT (id) DO NOTHING`, [hashSync("pw-admin-1", 4)]);
  if (!(await q(`SELECT 1 FROM public.scheduling_preferences`)).rowCount) await q(`INSERT INTO public.scheduling_preferences (id) VALUES ('default')`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
}, 240_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

async function inSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  return runInScheduleId(SID, fn);
}

describe("card #796 S5b: a schedule nobody set a time for backs up at the server's time", () => {
  it("no settings row: due at the server's time in the server's zone; Settings shows it in the schedule's zone", async () => {
    const svc = await import("@/lib/backup/auto-service");
    const { autoDue } = await import("@/lib/backup/auto");
    await q(`DELETE FROM public.backup_settings`);
    await serverTime("07:45", "America/Chicago"); // 13:45 UTC in December
    await scheduleZone(null); // the schedule's zone: UTC
    const s = await inSchedule(() => svc.readAutoState());
    const status = { ...s.status, lastAutoSuccessAt: new Date("2026-12-08T03:00:00Z") };
    expect(autoDue(new Date("2026-12-08T13:00:00Z"), s.settings, status, s.zone, { ownKey: false })).toBe(false);
    expect(autoDue(new Date("2026-12-08T13:46:00Z"), s.settings, status, s.zone, { ownKey: false })).toBe(true);
    const v = await inSchedule(() => svc.getAutoView(new Date("2026-12-08T12:00:00Z")));
    expect(v).toMatchObject({ autoTime: "13:45", zone: "UTC", storedZone: null, timeFromServer: true });
  }, 60_000);

  it("a schedule with its own row keeps its own time in its own zone", async () => {
    const svc = await import("@/lib/backup/auto-service");
    await serverTime("07:45", "America/Chicago");
    await scheduleZone(null);
    await setRow(true, null, "03:30");
    const s = await inSchedule(() => svc.readAutoState());
    expect(s.settings.autoTime).toBe("03:30");
    expect(s.zone).toBe("UTC");
    const v = await inSchedule(() => svc.getAutoView(new Date("2026-12-08T12:00:00Z")));
    expect(v.autoTime).toBe("03:30");
    expect(v.timeFromServer).toBeFalsy();
  }, 60_000);

  it("changing the schedule's zone with no row keeps the backup at the server's moment", async () => {
    const svc = await import("@/lib/backup/auto-service");
    await q(`DELETE FROM public.backup_settings`);
    await serverTime("07:45", "America/Chicago"); // 13:45 UTC = 14:45 in Berlin in December
    await scheduleZone(null);
    const { writeGate } = await import("@/lib/write-gate");
    const r = await inSchedule(() => writeGate.shared(() => svc.setTimeZone("Europe/Berlin", null, new Date("2026-12-08T12:00:00Z"))));
    expect(r.autoTime).toBe("14:45");
    expect(await row()).toMatchObject({ autoEnabled: true, autoChosenAt: null, autoTime: "14:45" });
    await scheduleZone(null);
  }, 60_000);

  it("review #5336: switching off and on with no row keeps the server's moment", async () => {
    const svc = await import("@/lib/backup/auto-service");
    const { writeGate } = await import("@/lib/write-gate");
    await q(`DELETE FROM public.backup_settings`);
    await serverTime("07:45", "America/Chicago"); // 13:45 UTC
    await scheduleZone(null);
    await inSchedule(() => writeGate.shared(() => svc.setAutoEnabled(false, { loginId: "ladmin" })));
    expect(await row()).toMatchObject({ autoEnabled: false, autoTime: "13:45" });
    await q(`DELETE FROM public.backup_settings`);
    await inSchedule(() => writeGate.shared(() => svc.setAutoEnabled(true, { loginId: "lsa" })));
    expect(await row()).toMatchObject({ autoEnabled: true, autoTime: "13:45" });
  }, 60_000);

  it("review #5336: a restore that puts the switch back on a file with no row keeps the server's moment", async () => {
    const { restoreBackup, snapshotPayload } = await import("@/lib/backup/service");
    await serverTime("07:45", "America/Chicago");
    await scheduleZone(null);
    await q(`DELETE FROM public.backup_settings`);
    const payload = await inSchedule(() => snapshotPayload()); // a file with no settings row (the server's time) …
    expect((payload.tables as Record<string, unknown[]>).backup_settings ?? []).toHaveLength(0);
    await setRow(false, "2026-11-01T00:00:00Z", "09:00"); // … restored by a schedule administrator over a chosen off
    await inSchedule(() => restoreBackup(Buffer.alloc(0), "a passphrase long enough", "replace", null, payload, { serverSettings: { loginId: "lsa" } } as never));
    expect(await row()).toEqual({ autoEnabled: false, autoChosenAt: new Date("2026-11-01T00:00:00Z"), autoTime: "13:45" });
  }, 120_000);
});

describe("card #796 S5b: no 'two days' warning before a new schedule's or company's first run", () => {
  it("autoHealth counts from when it was made when nothing else is known", async () => {
    const { autoHealth, DEFAULT_AUTO } = await import("@/lib/backup/auto");
    const now = new Date("2026-12-08T12:00:00Z");
    const s = { ...DEFAULT_AUTO, autoEnabled: true };
    const st0 = { lastAutoSuccessAt: null, lastAutoAttemptAt: null, lastAutoError: null };
    expect(autoHealth(now, s, st0, new Date("2026-12-08T11:00:00Z"))).toBeNull();
    expect(autoHealth(now, s, st0, new Date("2026-12-01T11:00:00Z"))).toMatch(/2 days/);
    expect(autoHealth(now, s, st0)).toMatch(/2 days/); // nothing known at all: still says so
  });

  it("a schedule made an hour ago shows no warning; one made long ago with no backup ever still does", async () => {
    const svc = await import("@/lib/backup/auto-service");
    await q(`DELETE FROM public.backup_settings`);
    await q(`DELETE FROM public.backup_status`);
    await q(`UPDATE yosched_dir.schedules SET "createdAt" = now() - interval '1 hour' WHERE id = $1`, [SID]);
    expect((await inSchedule(() => svc.getAutoView())).health).toBeNull();
    expect(await inSchedule(() => svc.currentAutoHealth())).toBeNull();
    await q(`UPDATE yosched_dir.schedules SET "createdAt" = now() - interval '5 days' WHERE id = $1`, [SID]);
    expect((await inSchedule(() => svc.getAutoView())).health).toMatch(/2 days/);
  }, 60_000);

  it("a company made an hour ago shows no warning; one made long ago with no backup ever still does", async () => {
    const { getCompanyAutoView } = await import("@/lib/backup/company-auto");
    await q(`DELETE FROM yosched_dir.company_backup_settings WHERE "companyId" = $1`, [MAIN]);
    await q(`DELETE FROM yosched_dir.company_backup_status WHERE "companyId" = $1`, [MAIN]);
    await q(`UPDATE yosched_dir.companies SET "createdAt" = now() - interval '1 hour' WHERE id = $1`, [MAIN]);
    expect((await getCompanyAutoView(MAIN, { isServerAdmin: true })).health).toBeNull();
    await q(`UPDATE yosched_dir.companies SET "createdAt" = now() - interval '5 days' WHERE id = $1`, [MAIN]);
    expect((await getCompanyAutoView(MAIN, { isServerAdmin: true })).health).toMatch(/2 days/);
  }, 60_000);
});

describe("card #796 S5b: the Admin home's automatic backup notices", () => {
  const setServerKey = (on: boolean) => q(on
    ? `UPDATE yosched_dir.server_backup_settings SET "publicKey" = 'pk', "keyId" = 'k1', "keyCreatedAt" = now(), "verifiedAt" = now() WHERE id = 'default'`
    : `UPDATE yosched_dir.server_backup_settings SET "publicKey" = NULL, "keyId" = NULL, "keyCreatedAt" = NULL, "verifiedAt" = NULL WHERE id = 'default'`);

  it("says the backups wait for the server's key until it is checked", async () => {
    const { autoBackupNotices } = await import("@/lib/backup/auto-notices");
    await serverTime("02:00", null);
    await setServerKey(false);
    expect((await autoBackupNotices()).waitingForServerKey).toBe(true);
    await setServerKey(true);
    expect((await autoBackupNotices()).waitingForServerKey).toBe(false);
  }, 60_000);

  it("lists a schedule that is off with nobody's choice, and not one that is on, has no row or was switched off by a person", async () => {
    const { autoBackupNotices } = await import("@/lib/backup/auto-notices");
    await setRow(false, null);
    const n = await autoBackupNotices();
    expect(n.off.map((o) => o.id)).toEqual([SID]);
    expect(n.off[0]).toMatchObject({ id: SID, name: expect.any(String), companyName: expect.any(String), href: expect.stringMatching(/^\/admin\//) });
    await setRow(false, "2026-12-01T00:00:00Z");
    expect((await autoBackupNotices()).off).toEqual([]);
    await setRow(true, null);
    expect((await autoBackupNotices()).off).toEqual([]);
    await q(`DELETE FROM public.backup_settings`);
    expect((await autoBackupNotices()).off).toEqual([]);
  }, 60_000);

  it("Turn on: a server administrator only; it records the choice; a schedule changed since is refused (409)", async () => {
    const { POST } = await import("@/app/api/server/backup/auto/schedule-on/route");
    const post = (body: unknown) => POST(new Request("http://x/yosched/api/server/backup/auto/schedule-on", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }));
    await setRow(false, null);
    as("lsa");
    expect((await post({ scheduleId: SID })).status).toBe(403);
    expect(await row()).toMatchObject({ autoEnabled: false, autoChosenAt: null });
    as("ladmin", true);
    expect((await post({ scheduleId: 42 })).status).toBe(400);
    expect((await post({ scheduleId: "nope" })).status).toBe(404);
    const r = await post({ scheduleId: SID });
    expect(r.status).toBe(200);
    const after = await row();
    expect(after?.autoEnabled).toBe(true);
    expect(after?.autoChosenAt).not.toBeNull();
    // Now someone's choice: the page that listed it is out of date.
    expect((await post({ scheduleId: SID })).status).toBe(409);
    await setRow(false, "2026-12-01T00:00:00Z"); // switched off by a person
    expect((await post({ scheduleId: SID })).status).toBe(409);
    expect(await row()).toMatchObject({ autoEnabled: false });
    // review #5336: the cap counts bytes, before the body is copied (under 1,024 characters, over 1,024 bytes).
    await setRow(false, null);
    expect((await post({ scheduleId: SID, pad: "é".repeat(700) })).status).toBe(413);
    expect(await row()).toMatchObject({ autoEnabled: false, autoChosenAt: null });
  }, 60_000);
});
