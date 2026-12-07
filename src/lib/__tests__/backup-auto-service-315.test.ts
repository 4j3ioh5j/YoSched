import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Card #315: automatic backups wired to the database. Card #796 S2: a schedule's files lock to the server's key
// (and its company's), never to a key of its own; switching on needs no key of its own.

type Row = Record<string, unknown>;
const h = vi.hoisted(() => ({ settings: null as Row | null, status: null as Row | null, prefs: null as Row | null, dir: "", txOpts: [] as unknown[],
  // Card #796 S2: the keys a schedule's files lock to (the server's and the company's), as the directory has them.
  lock: { server: null, company: null } as { server: { publicKey: string; keyId: string; keyCreatedAt: string } | null; company: { publicKey: string; keyId: string; keyCreatedAt: string } | null } }));

function matches(row: Row | null, where: Record<string, unknown>): boolean {
  if (!row) return false;
  return Object.entries(where).every(([k, v]) => (v && typeof v === "object" && "not" in (v as object) ? row[k] !== null && row[k] !== undefined : row[k] === v));
}
vi.mock("@/lib/prisma", () => {
  const table = (key: "settings" | "status" | "prefs", defaults: Row) => ({
    findUnique: async () => (h[key] ? { ...h[key] } : null),
    findFirst: async () => (h[key] ? { ...h[key] } : null),
    update: async ({ data }: { data: Row }) => { if (!h[key]) throw new Error("no row"); h[key] = { ...h[key], ...data }; return h[key]; },
    upsert: async ({ create, update }: { create: Row; update: Row }) => { h[key] = h[key] ? { ...h[key], ...update } : { ...defaults, ...create }; return h[key]; },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      if (!matches(h[key], where)) return { count: 0 };
      h[key] = { ...h[key], ...data }; return { count: 1 };
    },
  });
  const p: Record<string, unknown> = {
    backupSettings: table("settings", { autoEnabled: false, autoTime: "02:00", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10, publicKey: null, keyId: null, keyCreatedAt: null, verifiedAt: null, pendingPublicKey: null, pendingKeyId: null, pendingKeyCreatedAt: null }),
    backupStatus: table("status", { lastBackupAt: null, lastAutoSuccessAt: null, lastAutoAttemptAt: null, lastAutoError: null }),
  };
  p.schedulingPreferences = table("prefs", { timeZone: null });
  // Card #320 (trial): rows are created through Prisma upserts, never raw INSERTs (those miss @updatedAt).
  p.$executeRaw = async () => { throw new Error("raw writes are not used here"); };
  p.$queryRaw = async (strings: TemplateStringsArray) => {
    const sql = strings.join("?");
    if (!sql.includes("FOR UPDATE")) throw new Error("lock read without FOR UPDATE");
    return sql.includes('"autoTime"') ? [{ autoTime: h.settings!.autoTime }] : [{ timeZone: h.prefs!.timeZone }];
  };
  // Card #796 S5: the switch-off rule reads the login's server administrator flag (only "ladmin" here).
  // Card #796 S5b: the server's backup time (no row here: 02:00 UTC) and when the schedule was made (unknown here).
  p.$queryRawUnsafe = async (sql: string, id: string) => {
    if (sql.includes('"server_backup_settings"') || sql.includes('"createdAt" FROM yosched_dir."schedules"')) return [];
    if (sql.includes('FROM "scheduling_preferences"')) return [{ timeZone: h.prefs?.timeZone ?? null }]; // a new row's zone
    if (!sql.includes("isServerAdmin")) throw new Error(`unexpected ${sql}`);
    return [{ sa: id === "ladmin" }];
  };
  p.$transaction = async (fn: (tx: unknown) => unknown, opts?: unknown) => { h.txOpts.push(opts); return fn(p); };
  return { prisma: p };
});
vi.mock("@/lib/backup/server-rows", () => ({ ensureServerBackupRows: async () => {} }));
vi.mock("@/lib/backup/service", () => ({ backupDir: () => h.dir, snapshotPayload: async () => ({ format: 1, tables: {} }) }));
vi.mock("@/lib/backup/schedule-keys", async (orig) => ({ ...(await orig<object>()), scheduleLockKeys: async (id: string) => { if (id !== "s1") throw new Error(`wrong schedule ${id}`); return h.lock; } }));
vi.mock("@/lib/schedule-context", async (orig) => ({ ...(await orig<object>()), resolveSchedule: async () => ({ id: "s1", schemaName: "public" }) }));

import { setAutoEnabled, getAutoView, saveAutoSettings, setTimeZone, readAutoState, jobDeps, keyFileName, AutoConflictError } from "@/lib/backup/auto-service";
import { createBackupKey, decodeBackup } from "@/lib/backup/format";
import { runAutoBackup } from "@/lib/backup/auto-job";

const PASS = "correct horse battery staple";

beforeEach(async () => { h.lock = { server: null, company: null }; h.settings = null; h.status = null; h.prefs = null; h.txOpts = []; h.dir = await mkdtemp(path.join(os.tmpdir(), "yosched-autosvc-315-")); });
afterEach(async () => { await rm(h.dir, { recursive: true, force: true }); });

describe("automatic backup settings (card #315)", () => {
  it("card #796 S2: switching on needs no key of the schedule's own; every switch a person makes records when (autoChosenAt)", async () => {
    await setAutoEnabled(true);
    expect(h.settings).toMatchObject({ autoEnabled: true, publicKey: null });
    const on = h.settings!.autoChosenAt as Date;
    expect(on).toBeInstanceOf(Date);
    h.settings!.autoChosenAt = null;
    // Card #796 S5 (decision #116): off only by a server administrator; nothing changes for anyone else.
    await expect(setAutoEnabled(false)).rejects.toThrow(/Only a server administrator/);
    await expect(setAutoEnabled(false, { loginId: "lsa" })).rejects.toThrow(/Only a server administrator/);
    expect(h.settings).toMatchObject({ autoEnabled: true, autoChosenAt: null });
    await setAutoEnabled(false, { loginId: "ladmin" });
    expect(h.settings!.autoEnabled).toBe(false);
    expect(h.settings!.autoChosenAt).toBeInstanceOf(Date);
  });

  it("card #796 S2: the view names the keys the files lock to, and never a key waiting to be checked", async () => {
    h.settings = { id: "default", autoEnabled: true, autoTime: "02:00", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10, publicKey: "PK-OLD", keyId: "0000000000000000",
      keyCreatedAt: new Date("2026-01-05T00:00:00Z"), verifiedAt: new Date("2026-01-05T00:00:00Z"), pendingPublicKey: "PK-P", pendingKeyId: "1111111111111111", pendingKeyCreatedAt: new Date(), autoChosenAt: null };
    let v = await getAutoView();
    expect(v).toMatchObject({ pendingKey: null, lockedTo: { server: null, company: null }, key: { keyId: "0000000000000000" } });
    h.lock = { server: { publicKey: "PK-S", keyId: "5555555555555555", keyCreatedAt: "2026-11-17T01:00:00.000Z" }, company: { publicKey: "PK-C", keyId: "cccccccccccccccc", keyCreatedAt: "2026-12-01T01:00:00.000Z" } };
    v = await getAutoView();
    expect(v.lockedTo).toEqual({ server: { keyId: "5555555555555555", createdAt: "2026-11-17T01:00:00.000Z" }, company: { keyId: "cccccccccccccccc", createdAt: "2026-12-01T01:00:00.000Z" } });
    expect(JSON.stringify(v)).not.toContain("PK-");
  });

  it("saves the time and how many copies to keep", async () => {
    await saveAutoSettings({ autoTime: "01:00", keepDaily: 5, keepWeekly: 2, keepMonthly: 6, keepSafety: 3 }, null);
    expect(await getAutoView()).toMatchObject({ autoTime: "01:00", keepDaily: 5, keepWeekly: 2, keepMonthly: 6, keepSafety: 3, enabled: true }); // card #796 S5: a row made by a save is nobody's choice: on
  });

  it("reads settings and status in one consistent (repeatable read) transaction", async () => {
    await readAutoState();
    expect(h.txOpts).toEqual([expect.objectContaining({ isolationLevel: "RepeatableRead" })]);
  });

  it("warns about a key file left in the backup folder", async () => {
    await writeFile(path.join(h.dir, keyFileName(new Date("2026-11-17T00:00:00Z"), "abcdef0123456789")), "x");
    expect((await getAutoView()).keyFilesInFolder).toEqual(["YoSched key 2026-11-17 abcdef0123456789.yosched-key"]);
  });
});

describe("the real job dependencies (card #315)", () => {
  it("a run writes a file the server's key file opens, and records the success", async () => {
    const k = await createBackupKey(PASS, { N: 1024 });
    const keyFile = k.keyFile;
    h.lock.server = { publicKey: k.publicKey, keyId: k.keyId, keyCreatedAt: k.createdAt };
    await setAutoEnabled(true);
    const deps = { ...jobDeps(), now: () => new Date("2026-11-17T03:00:00Z"), log: () => {} };
    expect(await runAutoBackup(deps)).toBe("ok");
    const files = await readdir(h.dir);
    expect(files).toEqual(["YoSched auto 2026-11-17 0300 UTC.yosched-backup"]);
    const { readFile } = await import("node:fs/promises");
    expect(await decodeBackup(await readFile(path.join(h.dir, files[0])), PASS, { keyFile })).toEqual({ format: 1, tables: {} });
    expect(h.status).toMatchObject({ lastAutoSuccessAt: new Date("2026-11-17T03:00:00Z"), lastBackupAt: new Date("2026-11-17T03:00:00Z"), lastAutoError: null });
    const v = await getAutoView(new Date("2026-11-17T03:01:00Z"));
    expect(v).toMatchObject({ autoFiles: 1, health: null, lastSuccessAt: "2026-11-17T03:00:00.000Z" });
  });

  it("a failure is recorded and shows the amber note", async () => {
    const k = await createBackupKey(PASS, { N: 1024 });
    h.lock.server = { publicKey: k.publicKey, keyId: k.keyId, keyCreatedAt: k.createdAt };
    await setAutoEnabled(true);
    const deps = { ...jobDeps(), now: () => new Date("2026-11-17T03:00:00Z"), log: () => {}, write: async () => { throw Object.assign(new Error("no"), { code: "ENOSPC" }); } };
    expect(await runAutoBackup(deps)).toBe("failed");
    expect((await getAutoView()).health).toMatch(/failed: the backup folder can't be written \(ENOSPC\)/);
  });
});

describe("time zone (card #320)", () => {
  it("changing the zone converts the backup time so the moment stays the same", async () => {
    await saveAutoSettings({ autoTime: "01:00", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10 }, null);
    const r = await setTimeZone("America/Los_Angeles", null, new Date("2026-11-17T05:00:00Z"));
    expect(r).toEqual({ timeZone: "America/Los_Angeles", autoTime: "17:00" });
    const v = await getAutoView();
    expect(v).toMatchObject({ autoTime: "17:00", storedZone: "America/Los_Angeles", zone: "America/Los_Angeles" });
    // And back to UTC (the rollback step).
    expect(await setTimeZone("UTC", "America/Los_Angeles", new Date("2026-11-17T05:00:00Z"))).toEqual({ timeZone: "UTC", autoTime: "01:00" });
  });
  it("a page opened before the zone changed can't save its clock time", async () => {
    await setTimeZone("America/Los_Angeles", null);
    await expect(saveAutoSettings({ autoTime: "03:00", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10 }, null)).rejects.toBeInstanceOf(AutoConflictError);
    await expect(saveAutoSettings({ autoTime: "03:00", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10 }, undefined)).rejects.toBeInstanceOf(AutoConflictError);
    await expect(setTimeZone("UTC", null)).rejects.toBeInstanceOf(AutoConflictError);
    expect(h.settings?.autoTime).not.toBe("03:00");
    await saveAutoSettings({ autoTime: "03:00", keepDaily: 7, keepWeekly: 4, keepMonthly: 12, keepSafety: 10 }, "America/Los_Angeles");
    expect(h.settings?.autoTime).toBe("03:00");
  });
  it("refuses a zone that isn't real", async () => {
    await expect(setTimeZone("Mars/Olympus", null)).rejects.toThrow(/time zone/);
    expect(h.prefs?.timeZone ?? null).toBeNull();
  });
  it("the job reads the zone with the settings", async () => {
    await setTimeZone("America/Los_Angeles", null);
    expect((await readAutoState()).zone).toBe("America/Los_Angeles");
    expect((await jobDeps().readState()).zone).toBe("America/Los_Angeles");
  });
});
