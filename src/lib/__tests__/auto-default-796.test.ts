import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #796 S5: automatic backups are on by default, and only a server administrator switches one off (the owner's
// decision #116), on the switch and on every restore. "Never chosen" is on: a schedule with no settings row, a copy
// or a new schedule from a package, and a company with no row or whose row nobody chose for. A schedule row that is
// off and predates the "chosen" record is left off. No migration: a missing row and every new row mean on in code,
// so a rollback build still reads every file this one writes. On a REAL Postgres (a private embedded server; never
// the live one), the backups in a private folder.

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "cd".repeat(32);
  return { who: { loginId: "ladmin", isServerAdmin: true } as { loginId: string; isServerAdmin: boolean } };
});
vi.mock("@/lib/auth-guard", () => ({
  getSession: async () => {
    const who = st.who;
    if (!who.loginId) return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
    return { error: null, loginId: who.loginId, actor: { loginId: who.loginId, sv: 0, ep: "e" } };
  },
}));

let pg: TestPg;
let SID: string;
let MAIN: string;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { st.who = { loginId, isServerAdmin }; };
/** The schedule's settings row, made if missing (as a person's earlier save would have). */
const setRow = (enabled: boolean, chosenAt: string | null) => q(`INSERT INTO public.backup_settings (id, "autoEnabled", "autoChosenAt", "updatedAt") VALUES ('default', $1, $2, now())
  ON CONFLICT (id) DO UPDATE SET "autoEnabled" = EXCLUDED."autoEnabled", "autoChosenAt" = EXCLUDED."autoChosenAt"`, [enabled, chosenAt]);
const row = async () => (await q(`SELECT "autoEnabled", "autoChosenAt" FROM public.backup_settings`)).rows[0] as { autoEnabled: boolean; autoChosenAt: Date | null } | undefined;

beforeAll(async () => {
  process.env.YOSCHED_BACKUP_DIR = mkdtempSync(path.join(tmpdir(), "yosched-796s5-"));
  pg = await startTestPg(["public"]);
  ({ id: SID, companyId: MAIN } = (await q(`SELECT id, "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, 0, $1, now()),
    ('lsa', 'user-8@example.com', 'Schedule Admin', false, 0, $1, now())
    ON CONFLICT (id) DO NOTHING`, [hashSync("pw-admin-1", 4)]);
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
async function putAuto(body: unknown): Promise<Response> {
  const { PUT } = await import("@/app/api/backup/auto/route");
  return inSchedule(() => PUT(new Request("http://x/yosched/api/backup/auto", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })));
}

describe("card #796 S5: a schedule's automatic backup is on until someone chooses", () => {
  it("no settings row is on (and due at its time); saving the time first keeps it on and never chosen", async () => {
    const svc = await import("@/lib/backup/auto-service");
    const { autoDue } = await import("@/lib/backup/auto");
    await q(`DELETE FROM public.backup_settings`);
    const s = await inSchedule(() => svc.readAutoState());
    expect(s.settings.autoEnabled).toBe(true);
    expect(s.settings.autoChosenAt ?? null).toBeNull();
    expect(autoDue(new Date("2026-12-08T03:00:00Z"), s.settings, s.status, "UTC", { ownKey: false })).toBe(true);
    as("lsa");
    expect((await inSchedule(() => svc.getAutoView())).enabled).toBe(true);
    // The time saved on a schedule with no row makes the row: on, nobody's choice.
    const r = await putAuto({ autoTime: "03:30", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10, zoneAtLoad: s.storedZone });
    expect(r.status).toBe(200);
    expect(await row()).toEqual({ autoEnabled: true, autoChosenAt: null });
  }, 60_000);

  it("a row that is off from before the choice was recorded stays off", async () => {
    const svc = await import("@/lib/backup/auto-service");
    await setRow(false, null);
    expect((await inSchedule(() => svc.readAutoState())).settings.autoEnabled).toBe(false);
  }, 60_000);

  it("decision #116: only a server administrator switches it off; anyone who may back up switches it on", async () => {
    const svc = await import("@/lib/backup/auto-service");
    await setRow(true, null);
    as("lsa");
    let view = await inSchedule(() => svc.getAutoView(new Date(), { loginId: "lsa" }));
    expect(view.canSwitchOff).toBe(false);
    let r = await putAuto({ enabled: false });
    expect(r.status).toBe(403);
    expect((await r.json()).error).toBe(svc.AUTO_OFF_NEEDS_SERVER_ADMIN);
    expect(await row()).toEqual({ autoEnabled: true, autoChosenAt: null });
    // The lib refuses too, whoever calls it without a server administrator.
    await expect(inSchedule(() => svc.setAutoEnabled(false, { loginId: "lsa" }))).rejects.toThrow(svc.AUTO_OFF_NEEDS_SERVER_ADMIN);
    // A login made server administrator after the page loaded is read inside the write.
    as("ladmin", true);
    view = await inSchedule(() => svc.getAutoView(new Date(), { loginId: "ladmin" }));
    expect(view.canSwitchOff).toBe(true);
    r = await putAuto({ enabled: false });
    expect(r.status).toBe(200);
    expect((await r.json()).enabled).toBe(false);
    let now = await row();
    expect(now?.autoEnabled).toBe(false);
    expect(now?.autoChosenAt).toBeInstanceOf(Date);
    as("lsa");
    r = await putAuto({ enabled: true });
    expect(r.status).toBe(200);
    now = await row();
    expect(now?.autoEnabled).toBe(true);
    expect(now?.autoChosenAt).toBeInstanceOf(Date);
  }, 60_000);
});

describe("card #796 S5 (review #5286 NOTE): a restore never switches the automatic backup unless a server administrator restores", () => {
  async function restoreFileSaying(enabled: boolean, chosen: boolean, opts: Record<string, unknown>) {
    const { snapshotPayload } = await import("@/lib/backup/service");
    return restoreInto(await inSchedule(() => snapshotPayload()), enabled, chosen, opts);
  }
  async function restoreInto(payload: Awaited<ReturnType<typeof import("@/lib/backup/service").snapshotPayload>>, enabled: boolean, chosen: boolean, opts: Record<string, unknown>) {
    const { restoreBackup } = await import("@/lib/backup/service");
    const tbl = (payload.tables as Record<string, Record<string, unknown>[]>).backup_settings;
    expect(tbl).toHaveLength(1);
    tbl[0].autoEnabled = enabled;
    tbl[0].autoChosenAt = chosen ? "2026-01-02T03:04:05.000Z" : null;
    return inSchedule(() => restoreBackup(Buffer.alloc(0), "a passphrase long enough", "replace", null, payload, opts as never));
  }

  it("a company or schedule administrator's restore keeps the current switch and when it was chosen", async () => {
    await setRow(true, null);
    await restoreFileSaying(false, true, { serverSettings: { loginId: "lsa" } }); // the Settings restore route's shape
    expect(await row()).toEqual({ autoEnabled: true, autoChosenAt: null });
    await restoreFileSaying(false, true, {}); // a Company Admin's restore (company and schedule restore as admin)
    expect(await row()).toEqual({ autoEnabled: true, autoChosenAt: null });
    // A switch that was chosen stays exactly as chosen, both ways.
    await setRow(false, "2026-11-01T00:00:00Z");
    await restoreFileSaying(true, false, {});
    expect(await row()).toEqual({ autoEnabled: false, autoChosenAt: new Date("2026-11-01T00:00:00Z") });
  }, 120_000);

  it("with no row before (on, never chosen), the file's off is not taken", async () => {
    await setRow(true, null);
    const { snapshotPayload } = await import("@/lib/backup/service");
    const payload = await inSchedule(() => snapshotPayload()); // a file that has the row …
    await q(`DELETE FROM public.backup_settings`); // … restored over a schedule that has none
    await restoreInto(payload, false, true, { serverSettings: { loginId: "lsa" } });
    expect(await row()).toEqual({ autoEnabled: true, autoChosenAt: null });
  }, 120_000);

  it("a server administrator's restore takes the file's switch", async () => {
    await setRow(true, null);
    await restoreFileSaying(false, true, { serverSettings: { loginId: "ladmin" } });
    expect(await row()).toEqual({ autoEnabled: false, autoChosenAt: new Date("2026-01-02T03:04:05.000Z") });
    await restoreFileSaying(true, false, { serverSettings: true });
    expect(await row()).toEqual({ autoEnabled: true, autoChosenAt: null });
  }, 120_000);
});

describe("card #796 S5: copies and new schedules from a package start on, never chosen", () => {
  it("copy-schedule and schedule-package reset the copy's switch to on (and still drop the source's key)", async () => {
    const root = path.resolve(__dirname, "../../..");
    const fs = await import("node:fs");
    for (const f of ["src/lib/directory/copy-schedule.ts", "src/lib/directory/schedule-package.ts"]) {
      const src = fs.readFileSync(path.join(root, f), "utf8");
      expect(src).toMatch(/UPDATE "backup_settings" SET "autoEnabled" = true, "autoChosenAt" = NULL, "publicKey" = NULL/);
      expect(src).not.toMatch(/"autoEnabled" = false/);
    }
  });
});

describe("card #796 S5: a company's automatic backup is on until someone chooses", () => {
  it("no row, and a row nobody chose for, are on; a chosen off stays off; saving the time first keeps it on", async () => {
    const ca = await import("@/lib/backup/company-auto");
    await q(`DELETE FROM yosched_dir.company_backup_settings WHERE "companyId" = $1`, [MAIN]);
    expect((await ca.readCompanyAutoState(MAIN)).settings.autoEnabled).toBe(true);
    await q(`INSERT INTO yosched_dir.company_backup_settings ("companyId", "autoEnabled", "autoChosenAt", "updatedAt") VALUES ($1, false, NULL, now())`, [MAIN]);
    expect((await ca.readCompanyAutoState(MAIN)).settings.autoEnabled).toBe(true); // a pre-S5 row made by a time save
    expect((await ca.getCompanyAutoView(MAIN, { isServerAdmin: false })).enabled).toBe(true);
    await q(`UPDATE yosched_dir.company_backup_settings SET "autoChosenAt" = now() WHERE "companyId" = $1`, [MAIN]);
    expect((await ca.readCompanyAutoState(MAIN)).settings.autoEnabled).toBe(false);
    // A time saved on a company with no row makes it on and never chosen.
    await q(`DELETE FROM yosched_dir.company_backup_settings WHERE "companyId" = $1`, [MAIN]);
    const { getDirEpoch } = await import("@/lib/directory/logins");
    await ca.saveCompanyAutoSettings({ loginId: "ladmin", sv: 0, ep: await getDirEpoch() }, MAIN,
      { autoTime: "04:00", timeZone: null, keepDaily: 7, keepWeekly: 4, keepMonthly: 12 }, null);
    expect((await q(`SELECT "autoEnabled", "autoChosenAt" FROM yosched_dir.company_backup_settings WHERE "companyId" = $1`, [MAIN])).rows[0])
      .toEqual({ autoEnabled: true, autoChosenAt: null });
  }, 60_000);
});
