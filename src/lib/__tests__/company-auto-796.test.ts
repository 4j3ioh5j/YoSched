import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { NextResponse } from "next/server";
import { hashSync } from "bcryptjs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import { SCHEDULE_MIGRATIONS } from "@/lib/directory/schedule-migrations.generated";

// Card #796 S4: a company's automatic backup. One file per company in backupRoot()/companies/<id>/, built by the
// system (no person's permission), holding who the people are and nothing more (the owner's decision #117: no
// passwords or two-factor keys), locked to the server's key and the company's own checked key, checked by the
// company restore's own validator before it is written. On a REAL Postgres (a private embedded server; never the
// live one), the backups in a private folder, through the real job dependencies and the real routes.

const st = vi.hoisted(() => {
  process.env.TOTP_ENCRYPTION_KEY = "cd".repeat(32);
  return { who: { loginId: "ladmin", isServerAdmin: true } as { loginId: string; isServerAdmin: boolean } };
});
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
const KPASS = "a key passphrase long enough";
const SMTP = "smtp-secret-796";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const as = (loginId: string, isServerAdmin = false) => { st.who = { loginId, isServerAdmin }; };
type Co = { id: string; A: { id: string; schemaName: string } };
const CO: Record<string, Co> = {};

async function key(day: string) {
  const { createBackupKey } = await import("@/lib/backup/format");
  const k = await createBackupKey(KPASS, { N: 1024, createdAt: new Date(`${day}T01:00:00Z`) });
  return { file: k.keyFile, info: { publicKey: k.publicKey, keyId: k.keyId, keyCreatedAt: k.createdAt } };
}
let SERVER: Awaited<ReturnType<typeof key>>;
let COMPANY: Awaited<ReturnType<typeof key>>;

/** A company with one schedule; its administrator lca and a staff person with a password and two-factor sign-in. */
async function company(id: string, slug: string, opts: { deleted?: boolean } = {}): Promise<Co> {
  const { encrypt } = await import("@/lib/crypto");
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES ($1, $2, $3, 'active', now())`, [id, slug, `Company ${slug}`]);
  await q(`INSERT INTO yosched_dir.company_admins ("companyId", "loginId") VALUES ($1, 'lca')`, [id]);
  const staff = `ls${id}`;
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "totpSecret", "totpEnabled", "updatedAt")
    VALUES ($1, $2, 'Staff ' || $1, false, 0, $3, $4, true, now())`, [staff, `user-${100 + Object.keys(CO).length}@example.com`, hashSync("pw-staff-1", 4), encrypt("JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP")]);
  const { provisionSchedule } = await import("@/lib/directory/provision");
  const A = await provisionSchedule({ companyId: id, name: "A", slug: "a-sched", creator: { loginId: "ladmin", name: "Server Admin" } });
  for (const [uid, login, group] of [[`u${staff}`, staff, "Staff"], ["uca", "lca", "Admin"]]) {
    await q(`INSERT INTO ${A.schemaName}.users (id, name, "groupId", "loginId", "isActive", "updatedAt") SELECT $1, $2, id, $2, true, now() FROM ${A.schemaName}.groups WHERE name = $3`, [uid, login, group]);
  }
  await q(`INSERT INTO ${A.schemaName}.email_settings (id, enabled, host, password, "updatedAt") VALUES ('default', true, 'smtp.example.com', $1, now())
    ON CONFLICT (id) DO UPDATE SET enabled = true, host = EXCLUDED.host, password = EXCLUDED.password`, [encrypt(SMTP)]);
  if (opts.deleted) await q(`UPDATE yosched_dir.companies SET "deletedAt" = now() WHERE id = $1`, [id]);
  const co = { id, A: { id: A.id, schemaName: A.schemaName } };
  CO[id] = co;
  return co;
}

beforeAll(async () => {
  ROOT = mkdtempSync(path.join(tmpdir(), "yosched-796s4-"));
  process.env.YOSCHED_BACKUP_DIR = ROOT;
  pg = await startTestPg(["public"]);
  await q(`DELETE FROM public."_prisma_migrations"`);
  for (const mg of SCHEDULE_MIGRATIONS) await q(`INSERT INTO public."_prisma_migrations" (id, checksum, finished_at, migration_name, applied_steps_count) VALUES (gen_random_uuid()::text, $1, now(), $2, 1)`, [mg.checksum, mg.name]);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "sessionVersion", "passwordHash", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, 0, $1, now()),
    ('lca', 'user-3@example.com', 'Company Admin', false, 0, $1, now()),
    ('lother', 'user-6@example.com', 'Other Admin', false, 0, $1, now())`, [hashSync("pw-admin-1", 4)]);
  await q(`SET session_replication_role = replica;
    INSERT INTO public.groups (id, name, permissions, level, "updatedAt") VALUES ('gadm', 'Admin', ARRAY['data:backup'], 3, now());
    INSERT INTO public.users (id, name, "groupId", "loginId", "isActive", "updatedAt") VALUES ('uadm', 'Server Admin', 'gadm', 'ladmin', true, now());
    SET session_replication_role = origin;`);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
  SERVER = await key("2026-11-17");
  COMPANY = await key("2026-12-01");
  await (await import("@/lib/backup/server-rows")).ensureServerBackupRows();
  await q(`UPDATE yosched_dir.server_backup_settings SET "autoTime" = '00:00', "timeZone" = NULL`);
  await company("cauto", "co-auto");
  await company("c0fail", "co-fail");
  await company("cgone", "co-gone", { deleted: true });
}, 300_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

const folder = (id: string) => path.join(ROOT, "companies", id);
const files = (id: string) => (existsSync(folder(id)) ? readdirSync(folder(id)).sort() : []);
const fileAt = (id: string, name: string) => readFileSync(path.join(folder(id), name));
const status = async (id: string) => (await q(`SELECT * FROM yosched_dir.company_backup_status WHERE "companyId" = $1`, [id])).rows[0] ?? null;
async function switchOn(id: string, extra: Record<string, unknown> = {}) {
  await q(`INSERT INTO yosched_dir.company_backup_settings ("companyId", "autoEnabled", "autoChosenAt", "updatedAt") VALUES ($1, true, now(), now())
    ON CONFLICT ("companyId") DO UPDATE SET "autoEnabled" = true, "autoChosenAt" = now(), "keepDaily" = 7, "keepWeekly" = 4, "keepMonthly" = 12`, [id]);
  for (const [k, v] of Object.entries(extra)) await q(`UPDATE yosched_dir.company_backup_settings SET "${k}" = $2 WHERE "companyId" = $1`, [id, v]);
  await q(`DELETE FROM yosched_dir.company_backup_status WHERE "companyId" = $1`, [id]);
}
async function serverKey(on: boolean) {
  if (on) await q(`UPDATE yosched_dir.server_backup_settings SET "publicKey" = $1, "keyId" = $2, "keyCreatedAt" = $3, "verifiedAt" = now()`, [SERVER.info.publicKey, SERVER.info.keyId, SERVER.info.keyCreatedAt]);
  else await q(`UPDATE yosched_dir.server_backup_settings SET "publicKey" = NULL, "keyId" = NULL, "keyCreatedAt" = NULL, "verifiedAt" = NULL`);
}
async function companyKey(id: string, on: boolean) {
  await q(`DELETE FROM yosched_dir.company_backup_keys WHERE "companyId" = $1`, [id]);
  if (on) await q(`INSERT INTO yosched_dir.company_backup_keys ("companyId", "publicKey", "keyId", "keyCreatedAt", "verifiedAt", "updatedAt") VALUES ($1, $2, $3, $4, now(), now())`,
    [id, COMPANY.info.publicKey, COMPANY.info.keyId, COMPANY.info.keyCreatedAt]);
}
/** One run of the real company job at `at` (its status cleared first, so it is due). */
async function run(id: string, at: string, hooks: Record<string, unknown> = {}) {
  const { companyJobDeps } = await import("@/lib/backup/company-auto");
  const { runAutoBackup } = await import("@/lib/backup/auto-job");
  await q(`DELETE FROM yosched_dir.company_backup_status WHERE "companyId" = $1`, [id]);
  return runAutoBackup({ ...companyJobDeps(id, hooks as never), now: () => new Date(at) });
}

describe("card #796 S4: a company's automatic backup", () => {
  it("waits for the server's key; then writes an identity-only file in the company's folder, locked to the server's key and the company's, that the company restore opens with either; its schedules are marked backed up", async () => {
    const { WAITING_FOR_SERVER_KEY } = await import("@/lib/backup/auto");
    const { autoFileName } = await import("@/lib/backup/auto");
    const { readBackupHeader, decodeBackup } = await import("@/lib/backup/format");
    const { validateCompanyPackage } = await import("@/lib/directory/company-package");
    const co = CO.cauto;
    await switchOn(co.id);
    await serverKey(false);
    await companyKey(co.id, true);

    // No server key: nothing is built or written; the reason is recorded.
    expect(await run(co.id, "2026-12-08T03:00:00Z")).toBe("failed");
    expect((await status(co.id)).lastAutoError).toBe(WAITING_FOR_SERVER_KEY);
    expect(files(co.id)).toEqual([]);

    await serverKey(true);
    const before = new Date();
    expect(await run(co.id, "2026-12-08T03:00:00Z")).toBe("ok");
    const name = autoFileName(new Date("2026-12-08T03:00:00Z"));
    expect(files(co.id)).toEqual([name]);
    expect(await status(co.id)).toMatchObject({ lastAutoError: null, lastAutoSuccessAt: new Date("2026-12-08T03:00:00Z") });
    const bytes = fileAt(co.id, name);
    const head = readBackupHeader(bytes) as { format: number; recipients: { keyId: string }[] };
    expect(head.format).toBe(3);
    expect(head.recipients.map((r) => r.keyId)).toEqual([SERVER.info.keyId, COMPANY.info.keyId]);

    // Identity only (decision #117): no password, no two-factor key, no SMTP password.
    const text = JSON.stringify(await decodeBackup(bytes, KPASS, { keyFile: COMPANY.file }));
    const pkg = JSON.parse(text) as { kind: string; signInDetails: boolean; company: { id: string }; logins: Record<string, unknown>[]; schedules: { id: string }[] };
    expect(pkg).toMatchObject({ kind: "company-package", signInDetails: false, company: { id: co.id } });
    for (const l of pkg.logins) expect(Object.keys(l).sort()).toEqual(["email", "id", "name"]);
    expect(pkg.logins.map((l) => l.id).sort()).toEqual(["ladmin", "lca", `ls${co.id}`]); // ladmin made the schedule
    // No password hash or two-factor key anywhere (the schedule's own users rows carry their sign-in columns blank).
    expect(text).not.toMatch(/JBSWY3DP|\$2[aby]\$/);
    for (const s of (pkg as unknown as { schedules: { backup: { tables: { users: Record<string, unknown>[] } } }[] }).schedules) {
      for (const u of s.backup.tables.users) expect([u.passwordHash, u.totpSecret]).toEqual([null, null]);
    }
    expect(text).not.toContain(SMTP);
    expect(pkg.schedules.map((s) => s.id)).toEqual([co.A.id]);
    // The company restore's own validator takes it.
    validateCompanyPackage(JSON.parse(text), { migrations: "notNewer", maxSchedules: Number.POSITIVE_INFINITY });
    // Card #795: its schedule counts as backed up, at a time before the file was built.
    const mark = (await q(`SELECT "lastBackupAt" FROM ${co.A.schemaName}.backup_status`)).rows[0]?.lastBackupAt as Date | undefined;
    expect(mark).toBeInstanceOf(Date);
    expect(mark!.getTime()).toBeGreaterThanOrEqual(before.getTime() - 1000);

    // The company restore opens it with either key file (its Company Admin with the company's, a Server Admin with the server's).
    const check = async (keyFile: Buffer) => {
      const { POST } = await import("@/app/api/dir/companies/backup-restore/check/route");
      const form = new FormData();
      form.set("file", new Blob([new Uint8Array(bytes)]));
      form.set("passphrase", KPASS);
      form.set("keyfile", new Blob([new Uint8Array(keyFile)]), "k.yosched-key");
      return POST(new Request(`http://t/api/dir/companies/backup-restore/check?companyId=${co.id}`, { method: "POST", body: form }));
    };
    as("lca");
    expect((await check(COMPANY.file)).status).toBe(200);
    as("ladmin", true);
    expect((await check(SERVER.file)).status).toBe(200);
  }, 300_000);

  it("the time and zone are the server's until the company chooses its own", async () => {
    const { readCompanyAutoState } = await import("@/lib/backup/company-auto");
    const co = CO.cauto;
    await switchOn(co.id);
    await q(`UPDATE yosched_dir.server_backup_settings SET "autoTime" = '04:30', "timeZone" = 'America/Chicago'`);
    let s = await readCompanyAutoState(co.id);
    expect([s.settings.autoTime, s.zone]).toEqual(["04:30", "America/Chicago"]);
    await q(`UPDATE yosched_dir.company_backup_settings SET "autoTime" = '01:15', "timeZone" = 'Europe/Paris' WHERE "companyId" = $1`, [co.id]);
    s = await readCompanyAutoState(co.id);
    expect([s.settings.autoTime, s.zone]).toEqual(["01:15", "Europe/Paris"]);
    await q(`UPDATE yosched_dir.company_backup_settings SET "autoTime" = NULL, "timeZone" = NULL WHERE "companyId" = $1`, [co.id]);
    await q(`UPDATE yosched_dir.server_backup_settings SET "autoTime" = '00:00', "timeZone" = NULL`);
  }, 60_000);

  it("size limits apply before anything is written; a failed run removes nothing; the keep rule never removes the file just made", async () => {
    const co = CO.cauto;
    await serverKey(true);
    await companyKey(co.id, true);
    await switchOn(co.id, { keepDaily: 1, keepWeekly: 0, keepMonthly: 0 });
    mkdirSync(folder(co.id), { recursive: true });
    const old = ["2026-12-01", "2026-12-02", "2026-12-03"].map((d) => `YoSched auto ${d} 0000 UTC.yosched-backup`);
    const later = "YoSched auto 2027-01-01 0000 UTC.yosched-backup"; // a clock that was ahead once
    for (const n of [...old, later]) writeFileSync(path.join(folder(co.id), n), "old");
    const was = files(co.id);

    expect(await run(co.id, "2026-12-09T03:00:00Z", { maxBytes: 10 })).toBe("failed");
    expect((await status(co.id)).lastAutoError).toMatch(/too big|too large/i);
    expect(files(co.id)).toEqual(was);

    expect(await run(co.id, "2026-12-09T03:00:00Z")).toBe("ok");
    const made = "YoSched auto 2026-12-09 0300 UTC.yosched-backup";
    expect(files(co.id)).toEqual([made, later].sort());
  }, 300_000);

  it("deleted companies are skipped; one company's failure doesn't stop the others", async () => {
    const { tickEveryCompany } = await import("@/lib/backup/company-auto");
    await serverKey(true);
    for (const id of ["c0fail", "cauto", "cgone"]) { await switchOn(id); await companyKey(id, false); }
    // c0fail (first in id order) can't write: its folder is a file.
    mkdirSync(path.join(ROOT, "companies"), { recursive: true });
    writeFileSync(folder("c0fail"), "not a folder");
    // The run below uses the real clock. Files left by the test above (dated 2026-12-09 and
    // 2027-01-01) would be removed by the keep rule (one a day) on those real days, so the count
    // would not grow. Start from an empty folder, so no real date matters.
    rmSync(folder("cauto"), { recursive: true, force: true });
    mkdirSync(folder("cauto"), { recursive: true });
    const before = files("cauto").length;
    expect(before).toBe(0);
    await tickEveryCompany();
    expect((await status("c0fail")).lastAutoError).toMatch(/can't be written/);
    expect(files("cauto").length).toBe(before + 1);
    expect((await status("cauto")).lastAutoError).toBeNull();
    expect(await status("cgone")).toBeNull(); // never tried
    expect(existsSync(folder("cgone"))).toBe(false);
  }, 300_000);

  it("the job rereads the settings, the keys and the company under its gate", async () => {
    const { companyJobDeps } = await import("@/lib/backup/company-auto");
    const { autoTick } = await import("@/lib/backup/auto-job");
    const { DIRECTORY_GATE, gateFor } = await import("@/lib/write-gate");
    const { readBackupHeader } = await import("@/lib/backup/format");
    const co = CO.cauto;
    await serverKey(true);
    const at = "2026-12-10T03:00:00Z";
    const tick = () => autoTick({ ...companyJobDeps(co.id), now: () => new Date(at) }, `test:${co.id}`);
    /** A tick that passed its check outside the gate, while a restore holds it; `change` runs meanwhile. */
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
    const held = async (change: () => Promise<unknown>) => {
      // A restore holds the gate; the tick starts outside it (the gate is re-entrant inside its holder) and waits.
      let release!: () => void;
      let entered = false;
      const holding = gateFor(DIRECTORY_GATE).exclusive(() => { entered = true; return new Promise<void>((r) => { release = r; }); });
      while (!entered) await sleep(10);
      const p = tick();
      await sleep(300);
      await change();
      release();
      await holding;
      return p;
    };

    await switchOn(co.id); await companyKey(co.id, true);
    const n0 = files(co.id).length;
    expect(await held(() => q(`UPDATE yosched_dir.company_backup_settings SET "autoEnabled" = false WHERE "companyId" = $1`, [co.id]))).toBe("not-due");
    expect(files(co.id).length).toBe(n0);

    await switchOn(co.id);
    expect(await held(() => q(`UPDATE yosched_dir.companies SET "deletedAt" = now() WHERE id = $1`, [co.id]))).toBe("not-due");
    await q(`UPDATE yosched_dir.companies SET "deletedAt" = NULL WHERE id = $1`, [co.id]);
    expect(files(co.id).length).toBe(n0);

    await switchOn(co.id);
    expect(await held(() => companyKey(co.id, false))).toBe("ok");
    const name = "YoSched auto 2026-12-10 0300 UTC.yosched-backup";
    expect((readBackupHeader(fileAt(co.id, name)) as { recipients: { keyId: string }[] }).recipients.map((r) => r.keyId)).toEqual([SERVER.info.keyId]);
  }, 300_000);
});

describe("card #796 S4: the company's automatic backup settings (the company page's route)", () => {
  const route = () => import("@/app/api/dir/companies/backup-auto/route");
  const get = async (id: string) => (await route()).GET(new Request(`http://t/api/dir/companies/backup-auto?companyId=${id}`));
  const put = async (id: string, body: unknown) => (await route()).PUT(new Request(`http://t/api/dir/companies/backup-auto?companyId=${id}`,
    { method: "PUT", headers: { "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) }));

  it("its administrators switch it on and set the time and keep counts; only a server administrator switches it off (decision #116)", async () => {
    const co = CO.cauto;
    await q(`DELETE FROM yosched_dir.company_backup_settings WHERE "companyId" = $1`, [co.id]);
    as("lca");
    let res = await get(co.id);
    expect(res.status).toBe(200);
    let v = await res.json();
    expect(v).toMatchObject({ enabled: true, chosen: false, autoTime: null, timeZone: null, effectiveTime: "00:00", zone: "UTC", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, canSwitchOff: false });

    res = await put(co.id, { enabled: true });
    expect(res.status).toBe(200);
    v = await res.json();
    expect(v).toMatchObject({ enabled: true, chosen: true });

    res = await put(co.id, { enabled: false });
    expect(res.status).toBe(403);
    expect((await res.json()).error).toMatch(/server administrator/);
    expect((await (await get(co.id)).json()).enabled).toBe(true);

    res = await put(co.id, { autoTime: "01:30", timeZone: "America/Chicago", keepDaily: 3, keepWeekly: 2, keepMonthly: 1, versionAtLoad: v.version });
    expect(res.status).toBe(200);
    const v2 = await res.json();
    expect(v2).toMatchObject({ autoTime: "01:30", timeZone: "America/Chicago", effectiveTime: "01:30", zone: "America/Chicago", keepDaily: 3, keepWeekly: 2, keepMonthly: 1 });
    // A page opened before that change is refused, never overwrites.
    expect((await put(co.id, { autoTime: "02:00", timeZone: null, keepDaily: 3, keepWeekly: 2, keepMonthly: 1, versionAtLoad: v.version })).status).toBe(409);
    expect((await put(co.id, { autoTime: "25:00", timeZone: null, keepDaily: 3, keepWeekly: 2, keepMonthly: 1, versionAtLoad: v2.version })).status).toBe(400);
    expect((await put(co.id, { autoTime: null, timeZone: "Nowhere/City", keepDaily: 3, keepWeekly: 2, keepMonthly: 1, versionAtLoad: v2.version })).status).toBe(400);
    // Back to the server's time and zone.
    res = await put(co.id, { autoTime: null, timeZone: null, keepDaily: 3, keepWeekly: 2, keepMonthly: 1, versionAtLoad: v2.version });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ autoTime: null, timeZone: null, effectiveTime: "00:00", zone: "UTC" });

    as("ladmin", true);
    expect((await (await get(co.id)).json()).canSwitchOff).toBe(true);
    res = await put(co.id, { enabled: false });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ enabled: false, chosen: true });
  }, 120_000);

  it("others are refused before the body is read; a deleted company is refused; the body is capped", async () => {
    const co = CO.cauto;
    let read = false;
    // highWaterMark 0: the stream is pulled only when someone reads it.
    const body = () => new ReadableStream({ pull(c) { read = true; c.enqueue(new TextEncoder().encode(JSON.stringify({ enabled: true }))); c.close(); } }, { highWaterMark: 0 });
    const putStream = async (id: string) => (await route()).PUT(new Request(`http://t/api/dir/companies/backup-auto?companyId=${id}`,
      { method: "PUT", headers: { "content-type": "application/json" }, body: body(), duplex: "half" } as RequestInit));
    as("lother");
    expect((await get(co.id)).status).toBe(403);
    expect((await putStream(co.id)).status).toBe(403);
    expect(read).toBe(false);
    as("lca");
    expect((await get("cgone")).status).toBe(410);
    expect((await putStream("cgone")).status).toBe(410);
    expect(read).toBe(false);
    expect((await put(co.id, JSON.stringify({ enabled: true, pad: "x".repeat(5000) }))).status).toBe(413);
  }, 120_000);
});

describe("card #796 S3 follow-up: the company key routes decide who may before reading a body, and cap it", () => {
  const routes = () => import("@/app/api/dir/companies/backup-key/route");
  it("POST and DELETE take the company from the address: a refused caller's body is never read; a large body is refused; an old page is told to reload", async () => {
    const { POST, DELETE } = await routes();
    let read = false;
    const stream = (o: unknown) => new ReadableStream({ pull(c) { read = true; c.enqueue(new TextEncoder().encode(JSON.stringify(o))); c.close(); } }, { highWaterMark: 0 });
    const send = (fn: typeof POST, method: string, id: string | null, o: unknown) => fn(new Request(`http://t/api/dir/companies/backup-key${id === null ? "" : `?companyId=${id}`}`,
      { method, headers: { "content-type": "application/json" }, body: stream(o), duplex: "half" } as RequestInit));
    as("lother");
    expect((await send(POST, "POST", "cauto", { companyId: "cauto", passphrase: KPASS })).status).toBe(403);
    expect((await send(DELETE, "DELETE", "cauto", { companyId: "cauto", keyId: "0123456789abcdef" })).status).toBe(403);
    expect(read).toBe(false);
    as("lca");
    // A page opened before this change sends the company in the body only.
    const stale = await send(POST, "POST", null, { companyId: "cauto", passphrase: KPASS });
    expect(stale.status).toBe(409);
    expect((await stale.json()).error).toMatch(/Reload the page/);
    // A body naming another company than the address.
    expect((await send(POST, "POST", "cauto", { companyId: "c0fail", passphrase: KPASS })).status).toBe(400);
    const big = await POST(new Request("http://t/api/dir/companies/backup-key?companyId=cauto",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ companyId: "cauto", passphrase: "x".repeat(5000) }) }));
    expect(big.status).toBe(413);
    // The new page's request works.
    const ok = await POST(new Request("http://t/api/dir/companies/backup-key?companyId=cauto",
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ companyId: "cauto", passphrase: KPASS }) }));
    expect(ok.status).toBe(200);
  }, 120_000);
});
