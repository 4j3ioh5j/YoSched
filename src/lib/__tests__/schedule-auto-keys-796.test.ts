import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #796 S2: a schedule's automatic backup is locked to the server's key, plus its company's key once that is
// verified, never to a key of the schedule's own (schedule keys are retired). On a REAL Postgres (a private
// embedded server; never the live one), the backups in a private folder, through the real job dependencies.

let pg: TestPg;
let SID: string;
let MAIN: string;
const KPASS = "a key passphrase long enough";
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

beforeAll(async () => {
  process.env.YOSCHED_BACKUP_DIR = mkdtempSync(path.join(tmpdir(), "yosched-796s2-"));
  pg = await startTestPg(["public"]);
  ({ id: SID, companyId: MAIN } = (await q(`SELECT id, "companyId" FROM yosched_dir.schedules WHERE "schemaName" = 'public'`)).rows[0]);
  (await import("@/lib/directory/schedules")).setScheduleLoaderForTests(null);
}, 240_000);

afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  await closeDirPrisma();
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll();
  await pg?.stop();
}, 180_000);

async function key(day: string) {
  const { createBackupKey } = await import("@/lib/backup/format");
  const k = await createBackupKey(KPASS, { N: 1024, createdAt: new Date(`${day}T01:00:00Z`) });
  return { file: k.keyFile, publicKey: k.publicKey, keyId: k.keyId, createdAt: k.createdAt };
}

/** One run of the real schedule job at `at` (made due first). */
async function run(at: string) {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { jobDeps } = await import("@/lib/backup/auto-service");
  const { runAutoBackup } = await import("@/lib/backup/auto-job");
  await q(`UPDATE public.backup_status SET "lastAutoAttemptAt" = NULL, "lastAutoSuccessAt" = NULL, "lastAutoError" = NULL`);
  return runInScheduleId(SID, () => runAutoBackup({ ...jobDeps(), now: () => new Date(at) }));
}
const autoFiles = () => readdirSync(process.env.YOSCHED_BACKUP_DIR!).filter((n) => n.startsWith("YoSched auto ")).sort();
const fileAt = (name: string) => readFileSync(path.join(process.env.YOSCHED_BACKUP_DIR!, name));

describe("card #796 S2: a schedule's automatic files lock to the server's key and its company's", () => {
  it("switches on with no key of its own; waits for the server's key; then locks to it, and to the company's once verified", async () => {
    const { runInScheduleId } = await import("@/lib/schedule-context");
    const svc = await import("@/lib/backup/auto-service");
    const { WAITING_FOR_SERVER_KEY } = await import("@/lib/backup/schedule-keys");
    const { readBackupHeader, decodeBackup, encodeAutoBackup } = await import("@/lib/backup/format");

    // The schedule's own old key (from before S2) stays in its row but locks nothing new.
    const old = await key("2026-01-05");
    const { writeGate } = await import("@/lib/write-gate");
    await runInScheduleId(SID, () => writeGate.shared(() => svc.setAutoEnabled(true)));
    await q(`UPDATE public.backup_settings SET "autoTime" = '00:00', "publicKey" = $1, "keyId" = $2, "keyCreatedAt" = $3, "verifiedAt" = now()`, [old.publicKey, old.keyId, old.createdAt]);
    expect((await q(`SELECT "autoEnabled", "autoChosenAt" IS NOT NULL AS chosen FROM public.backup_settings`)).rows[0]).toEqual({ autoEnabled: true, chosen: true });
    // Keep the server row keyless even though it is seeded from the first schedule's settings on first read.
    const { ensureServerBackupRows } = await import("@/lib/backup/server-rows");
    await ensureServerBackupRows();
    await q(`UPDATE yosched_dir.server_backup_settings SET "publicKey" = NULL, "keyId" = NULL, "keyCreatedAt" = NULL, "verifiedAt" = NULL`);

    // 1. No server key: nothing is written, and the reason is recorded and shown.
    expect(await run("2026-12-08T03:00:00Z")).toBe("failed");
    expect(autoFiles()).toEqual([]);
    expect((await q(`SELECT "lastAutoError" FROM public.backup_status`)).rows[0].lastAutoError).toBe(WAITING_FOR_SERVER_KEY);
    let view = await runInScheduleId(SID, () => svc.getAutoView(new Date("2026-12-08T03:05:00Z")));
    expect(view.health).toBe(WAITING_FOR_SERVER_KEY);
    expect(view.lockedTo).toEqual({ server: null, company: null });

    // 2. The server's key, verified: a format-3 file locked to it alone, which its key file opens.
    const server = await key("2026-11-17");
    await q(`UPDATE yosched_dir.server_backup_settings SET "publicKey" = $1, "keyId" = $2, "keyCreatedAt" = $3, "verifiedAt" = now()`, [server.publicKey, server.keyId, server.createdAt]);
    // A company key still waiting to be checked locks nothing.
    const company = await key("2026-12-01");
    await q(`INSERT INTO yosched_dir.company_backup_keys ("companyId", "publicKey", "keyId", "keyCreatedAt", "verifiedAt", "updatedAt") VALUES ($1, $2, $3, $4, NULL, now())`,
      [MAIN, company.publicKey, company.keyId, company.createdAt]);
    expect(await run("2026-12-08T04:00:00Z")).toBe("ok");
    const f1 = "YoSched auto 2026-12-08 0400 UTC.yosched-backup";
    expect(autoFiles()).toEqual([f1]);
    expect(readBackupHeader(fileAt(f1))).toEqual({ format: 3, recipients: [{ keyId: server.keyId, keyCreatedAt: server.createdAt }] });
    expect(await decodeBackup(fileAt(f1), KPASS, { keyFile: server.file })).toHaveProperty("tables");
    await expect(decodeBackup(fileAt(f1), KPASS, { keyFile: old.file })).rejects.toThrow(/doesn't fit this backup/);
    view = await runInScheduleId(SID, () => svc.getAutoView(new Date("2026-12-08T04:05:00Z")));
    expect(view.health).toBeNull();
    expect(view.lockedTo).toEqual({ server: { keyId: server.keyId, createdAt: server.createdAt }, company: null });

    // 3. The company's key, verified: both keys, server first; either key file opens it.
    await q(`UPDATE yosched_dir.company_backup_keys SET "verifiedAt" = now() WHERE "companyId" = $1`, [MAIN]);
    expect(await run("2026-12-08T05:00:00Z")).toBe("ok");
    const f2 = "YoSched auto 2026-12-08 0500 UTC.yosched-backup";
    expect(readBackupHeader(fileAt(f2))).toEqual({ format: 3, recipients: [{ keyId: server.keyId, keyCreatedAt: server.createdAt }, { keyId: company.keyId, keyCreatedAt: company.createdAt }] });
    for (const k of [server, company]) expect(await decodeBackup(fileAt(f2), KPASS, { keyFile: k.file })).toHaveProperty("tables");
    view = await runInScheduleId(SID, () => svc.getAutoView(new Date("2026-12-08T05:05:00Z")));
    expect(view.lockedTo?.company).toEqual({ keyId: company.keyId, createdAt: company.createdAt });

    // 4. A file made before S2 with the schedule's own key still opens with that key file.
    const before = await encodeAutoBackup({ format: 1, tables: {} }, { publicKey: old.publicKey, keyId: old.keyId, keyCreatedAt: old.createdAt });
    expect(await decodeBackup(before, KPASS, { keyFile: old.file })).toEqual({ format: 1, tables: {} });
  }, 240_000);

  it("schedule keys are retired: the old key routes' service calls are gone", async () => {
    const svc = (await import("@/lib/backup/auto-service")) as Record<string, unknown>;
    expect(svc.createPendingKey).toBeUndefined();
    expect(svc.verifyPendingKey).toBeUndefined();
  });
});
