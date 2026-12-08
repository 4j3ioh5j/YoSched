import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import type { DirectoryPayload } from "../backup/directory";

// Card #613 slice 3a: the companies frozen for a move travel in the server's backup (directory format 11), against a
// private embedded Postgres (never the live database). A logins restore and a first-run restore replace the table
// with the file's; an older file (format 10) leaves it as it is; a damaged list is refused before anything is
// written. A restore is never refused because of a move.

let pg: TestPg;
let root: string;
const savedDir = process.env.YOSCHED_BACKUP_DIR;
const savedAuth = process.env.AUTH_URL;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const PASS = "a long enough passphrase";
const T = 60_000;
const NORTH = "cnorthxxxxxxxxxxxxxxxxxxx";
const SOUTH = "csouthxxxxxxxxxxxxxxxxxxx";
const FROZEN = "2026-12-01T10:00:00.000Z";

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}
type Row = { companyId: string; toName: string; toAddress: string; frozenAt: string; toCompanySlug: string | null; movedAt: string | null };
const moves = async (): Promise<Row[]> => (await q(`SELECT "companyId", "toName", "toAddress", "frozenAt", "toCompanySlug", "movedAt" FROM yosched_dir.company_moves ORDER BY "companyId"`)).rows
  .map((r) => ({ ...r, frozenAt: (r.frozenAt as Date).toISOString(), movedAt: r.movedAt ? (r.movedAt as Date).toISOString() : null }));
const entry = (over: Partial<Row> = {}): Row => ({ companyId: NORTH, toName: "Example South", toAddress: "https://south.example.com", frozenAt: FROZEN, toCompanySlug: null, movedAt: null, ...over });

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
  root = mkdtempSync(path.join(tmpdir(), "ys-moves-613s3a-"));
  process.env.YOSCHED_BACKUP_DIR = root;
  process.env.AUTH_URL = "https://devbox-1.example";
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit','data:backup'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now())`);
  await q(`INSERT INTO yosched_dir.companies (id, slug, name, status, "updatedAt") VALUES
    ($1, 'north', 'Example North', 'active', now()), ($2, 'south', 'Example Other', 'active', now())`, [NORTH, SOUTH]);
  await q(`INSERT INTO yosched_dir.company_moves ("companyId", "toName", "toAddress", "frozenAt", "updatedAt") VALUES ($1, 'Example South', 'https://south.example.com', $2, now())`, [NORTH, FROZEN]);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
}, 180_000);

afterAll(async () => {
  await stopServer();
  if (savedDir === undefined) delete process.env.YOSCHED_BACKUP_DIR; else process.env.YOSCHED_BACKUP_DIR = savedDir;
  if (savedAuth === undefined) delete process.env.AUTH_URL; else process.env.AUTH_URL = savedAuth;
  rmSync(root, { recursive: true, force: true });
});

describe("card #613 3a: the companies being moved in the server's backup (format 11)", () => {
  it("a logins backup carries them; a restore replaces them (a frozen company too), and its safety copy undoes it", async () => {
    const svc = await import("../backup/service");
    const { encodeBackup, decodeBackup } = await import("../backup/format");
    const file = await svc.directoryPayload();
    expect(file.format).toBe(11);
    expect(file.companyMoves).toEqual([entry()]);

    const changed = structuredClone(file);
    changed.companyMoves = [entry({ companyId: SOUTH, toName: "Example West", toAddress: "https://west.example.com" }),
      entry({ companyId: "cgonexxxxxxxxxxxxxxxxxxxx", toCompanySlug: "gone", movedAt: "2026-12-02T10:00:00.000Z" })];
    const r = await svc.restoreDirectory(await encodeBackup(changed, PASS), PASS, null, await actor());
    expect(await moves()).toEqual([
      entry({ companyId: "cgonexxxxxxxxxxxxxxxxxxxx", toCompanySlug: "gone", movedAt: "2026-12-02T10:00:00.000Z" }),
      entry({ companyId: SOUTH, toName: "Example West", toAddress: "https://west.example.com" }),
    ]);
    // A row whose company is not here is inert: the Admin pages list only those that are.
    const { listCompanyMoves } = await import("@/lib/directory/company-moves");
    expect([...(await listCompanyMoves()).keys()]).toEqual([SOUTH]);

    const undo = (await decodeBackup(readFileSync(path.join(root, "directory", r.safetyFile)), PASS)) as DirectoryPayload;
    expect(undo.companyMoves).toEqual([entry()]);
    await svc.restoreDirectory(await encodeBackup(undo, PASS), PASS, null, await actor());
    expect(await moves()).toEqual([entry()]);
  }, T);

  it.each([
    ["an extra key", (e: Row) => ({ ...e, extra: 1 })],
    ["a missing key", (e: Row) => { const { movedAt: _m, ...rest } = e; return rest; }],
    ["an address that is not an origin", (e: Row) => ({ ...e, toAddress: "https://south.example.com/path" })],
    ["a name with spaces around it", (e: Row) => ({ ...e, toName: " South" })],
    ["a new address without the switch time", (e: Row) => ({ ...e, toCompanySlug: "north" })],
    ["a switch time without the new address", (e: Row) => ({ ...e, movedAt: FROZEN })],
    ["a new address that is not an address", (e: Row) => ({ ...e, toCompanySlug: "Not An/Address", movedAt: FROZEN })],
    ["a bad time", (e: Row) => ({ ...e, frozenAt: "yesterday" })],
  ])("refuses a file whose list has %s, writing nothing", async (_label, damage) => {
    const svc = await import("../backup/service");
    const { encodeBackup } = await import("../backup/format");
    const { BackupFileError } = await import("../backup/format");
    const bad = structuredClone(await svc.directoryPayload()) as unknown as { companyMoves: unknown[] };
    bad.companyMoves = [damage(entry({ companyId: SOUTH }))];
    await expect(svc.restoreDirectory(await encodeBackup(bad, PASS), PASS, null, await actor())).rejects.toBeInstanceOf(BackupFileError);
    expect(await moves()).toEqual([entry()]);
  }, T);

  it("refuses one company listed twice, a format 11 file without the list, and an older format carrying one", async () => {
    const svc = await import("../backup/service");
    const { encodeBackup, BackupFileError } = await import("../backup/format");
    const twice = structuredClone(await svc.directoryPayload());
    twice.companyMoves = [entry({ companyId: SOUTH }), entry({ companyId: SOUTH, toName: "Other" })];
    await expect(svc.restoreDirectory(await encodeBackup(twice, PASS), PASS, null, await actor())).rejects.toThrow(/twice/);
    const without = structuredClone(await svc.directoryPayload()) as Partial<DirectoryPayload>;
    delete without.companyMoves;
    await expect(svc.restoreDirectory(await encodeBackup(without, PASS), PASS, null, await actor())).rejects.toBeInstanceOf(BackupFileError);
    const older = structuredClone(await svc.directoryPayload()) as DirectoryPayload;
    (older as { format: number }).format = 10;
    await expect(svc.restoreDirectory(await encodeBackup(older, PASS), PASS, null, await actor())).rejects.toBeInstanceOf(BackupFileError);
    expect(await moves()).toEqual([entry()]);
  }, T);

  it("an older logins backup (format 10, no list) leaves the table as it is", async () => {
    const svc = await import("../backup/service");
    const { encodeBackup } = await import("../backup/format");
    const older = structuredClone(await svc.directoryPayload()) as Partial<DirectoryPayload> & { format: number };
    delete older.companyMoves;
    older.format = 10;
    await svc.restoreDirectory(await encodeBackup(older, PASS), PASS, null, await actor());
    expect(await moves()).toEqual([entry()]);
  }, T);

  it("the server backup carries them in its logins part", async () => {
    const { buildServerBackup } = await import("../backup/server-backup");
    const b = await buildServerBackup();
    expect(b.directory.format).toBe(11);
    expect(b.directory.companyMoves).toEqual([entry()]);
  }, T);

  it("a first-run restore on a fresh install takes the file's list", async () => {
    const svc = await import("../backup/service");
    const { encodeBackup } = await import("../backup/format");
    const bytes = await encodeBackup(await svc.directoryPayload(), PASS);
    await stopServer();
    pg = await startTestPg(["public"], ["public"]);
    await q(`SET search_path = public`);
    const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
    setScheduleLoaderForTests(null);
    expect(await moves()).toEqual([]);
    const r = await svc.restoreFirstRun(bytes, PASS, null);
    expect(r.kind).toBe("directory");
    expect(await moves()).toEqual([entry()]);
  }, 180_000);
});
