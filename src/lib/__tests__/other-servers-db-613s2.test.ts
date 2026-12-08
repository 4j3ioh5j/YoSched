import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import type { DirectoryPayload } from "../backup/directory";

// Card #613 slice 2: the list of other servers, against a private embedded Postgres (never the live database).
// Server administrators add, edit and remove entries (rechecked inside the write; Edit and Remove compare the
// row's updatedAt); at most 200, strictly, even when two adds race. The list travels in the server's backup
// (directory format 10): a logins restore and a first-run restore replace the list with the file's, an older
// file leaves it alone, and an entry with this server's own address is left out and counted.

let pg: TestPg;
let root: string;
const savedDir = process.env.YOSCHED_BACKUP_DIR;
const savedAuth = process.env.AUTH_URL;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const PASS = "a long enough passphrase";
const T = 60_000;
const OWN = "https://devbox-1.example";

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}
const list = async () => (await q(`SELECT name, address FROM yosched_dir.other_servers ORDER BY name, id`)).rows as { name: string; address: string }[];
const statusOf = async (p: Promise<unknown>) => {
  const { OtherServerError } = await import("@/lib/directory/other-servers");
  try { await p; } catch (e) { if (e instanceof OtherServerError) return e.status; throw e; }
  return 0;
};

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
  root = mkdtempSync(path.join(tmpdir(), "ys-servers-613s2-"));
  process.env.YOSCHED_BACKUP_DIR = root;
  process.env.AUTH_URL = OWN;
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit','data:backup'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "passwordHash", "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', 'hash-1', true, now()),
    ('ladmin2', 'user-3@example.com', 'Second Admin', 'hash-3', true, now()),
    ('luser', 'user-2@example.com', 'Someone', 'hash-2', false, now())`);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
}, 180_000);

afterAll(async () => {
  await stopServer();
  if (savedDir === undefined) delete process.env.YOSCHED_BACKUP_DIR; else process.env.YOSCHED_BACKUP_DIR = savedDir;
  if (savedAuth === undefined) delete process.env.AUTH_URL; else process.env.AUTH_URL = savedAuth;
  rmSync(root, { recursive: true, force: true });
});

describe("the list of other servers (card #613 slice 2)", () => {
  it("a server administrator adds, edits and removes entries; the list reads by name", async () => {
    const os = await import("@/lib/directory/other-servers");
    const west = await os.addOtherServer(await actor(), { name: "West", address: "HTTPS://West.Example.com/" });
    expect(west.address).toBe("https://west.example.com");
    await os.addOtherServer(await actor(), { name: "East", address: "https://east.example.com" });
    expect((await os.listOtherServers()).map((s) => s.name)).toEqual(["East", "West"]);
    const edited = await os.editOtherServer(await actor(), west.id, { name: "West 2", address: "https://west2.example.com" }, west.updatedAt.toISOString());
    expect(edited).toMatchObject({ name: "West 2", address: "https://west2.example.com" });
    // The page's copy is now stale: Edit and Remove refuse it.
    expect(await statusOf(os.editOtherServer(await actor(), west.id, { name: "W", address: "https://w.example.com" }, west.updatedAt.toISOString()))).toBe(409);
    expect(await statusOf(os.removeOtherServer(await actor(), west.id, west.updatedAt.toISOString()))).toBe(409);
    expect(await statusOf(os.removeOtherServer(await actor(), "nope", edited.updatedAt.toISOString()))).toBe(404);
    expect(await statusOf(os.editOtherServer(await actor(), "nope", { name: "W", address: "https://w.example.com" }, edited.updatedAt.toISOString()))).toBe(404);
    await os.removeOtherServer(await actor(), west.id, edited.updatedAt.toISOString());
    expect(await list()).toEqual([{ name: "East", address: "https://east.example.com" }]);
  }, T);

  it("refuses a second entry with one address, this server's own address, and an edit onto another entry's address", async () => {
    const os = await import("@/lib/directory/other-servers");
    expect(await statusOf(os.addOtherServer(await actor(), { name: "Again", address: "https://EAST.example.com/" }))).toBe(409);
    expect(await statusOf(os.addOtherServer(await actor(), { name: "Me", address: OWN }))).toBe(400);
    const north = await os.addOtherServer(await actor(), { name: "North", address: "https://north.example.com" });
    expect(await statusOf(os.editOtherServer(await actor(), north.id, { name: "North", address: "https://east.example.com" }, north.updatedAt.toISOString()))).toBe(409);
    expect(await statusOf(os.editOtherServer(await actor(), north.id, { name: "North", address: OWN }, north.updatedAt.toISOString()))).toBe(400);
    expect((await list()).map((s) => s.name)).toEqual(["East", "North"]);
  }, T);

  it("only a server administrator with a live session writes", async () => {
    const os = await import("@/lib/directory/other-servers");
    const { SessionEndedError, NotServerAdminError } = await import("@/lib/directory/dir-write");
    await expect(os.addOtherServer(await actor("luser"), { name: "X", address: "https://x.example.com" })).rejects.toBeInstanceOf(NotServerAdminError);
    await expect(os.addOtherServer({ ...(await actor()), sv: 999 }, { name: "X", address: "https://x.example.com" })).rejects.toBeInstanceOf(SessionEndedError);
    expect((await list()).map((s) => s.name)).toEqual(["East", "North"]);
  }, T);

  it("holds at most 200, strictly, when two adds race for the last place (review #5353)", async () => {
    const os = await import("@/lib/directory/other-servers");
    const have = (await list()).length;
    await q(`INSERT INTO yosched_dir.other_servers (id, name, address, "updatedAt")
      SELECT 'fill' || g, 'Fill ' || lpad(g::text, 3, '0'), 'https://fill' || g || '.example.com', now() FROM generate_series(1, $1::int) g`, [os.MAX_OTHER_SERVERS - 1 - have]);
    // Two server administrators (review #5357): one actor's own login lock would line the adds up by itself.
    const [a, b] = [await actor(), await actor("ladmin2")];
    const results = await Promise.all([
      statusOf(os.addOtherServer(a, { name: "Race A", address: "https://race-a.example.com" })),
      statusOf(os.addOtherServer(b, { name: "Race B", address: "https://race-b.example.com" })),
    ]);
    expect(results.sort()).toEqual([0, 409]);
    expect((await list()).length).toBe(os.MAX_OTHER_SERVERS);
    await q(`DELETE FROM yosched_dir.other_servers WHERE id LIKE 'fill%' OR name LIKE 'Race %'`);
  }, T);
});

describe("the add lock (review #5357)", () => {
  it("conflicts with itself, so a second add counts only after the first commits; two edits or removes do not wait on each other", async () => {
    const { OTHER_SERVERS_ADD_LOCK_SQL, OTHER_SERVERS_WRITE_LOCK_SQL } = await import("@/lib/directory/other-servers");
    const first = pg.newClient(), second = pg.newClient();
    await first.connect(); await second.connect();
    try {
      await first.query("BEGIN"); await first.query(OTHER_SERVERS_ADD_LOCK_SQL);
      await second.query("BEGIN"); await second.query("SET LOCAL lock_timeout = '300ms'");
      await expect(second.query(OTHER_SERVERS_ADD_LOCK_SQL)).rejects.toMatchObject({ code: "55P03" });
      await second.query("ROLLBACK"); await first.query("ROLLBACK");
      // Two edits or removes do not wait on each other (their rows' compare-and-set decides).
      await first.query("BEGIN"); await first.query(OTHER_SERVERS_WRITE_LOCK_SQL);
      await second.query("BEGIN"); await second.query("SET LOCAL lock_timeout = '300ms'");
      await expect(second.query(OTHER_SERVERS_WRITE_LOCK_SQL)).resolves.toBeDefined();
    } finally {
      await second.query("ROLLBACK").catch(() => {}); await first.query("ROLLBACK").catch(() => {});
      await first.end(); await second.end();
    }
  }, T);
});

describe("the other servers in the server's backup (format 10)", () => {
  it("a logins backup carries the list; a restore replaces it, skips this server's own address, and its safety copy undoes it", async () => {
    const svc = await import("../backup/service");
    const { encodeBackup, decodeBackup } = await import("../backup/format");
    const file = await svc.directoryPayload();
    expect(file.format).toBe(11); // card #613 3a: format 11 adds the company moves
    const rows = (await q(`SELECT id, name, address, "createdAt" FROM yosched_dir.other_servers ORDER BY id`)).rows;
    expect(file.otherServers).toEqual(rows.map((r) => ({ id: r.id, name: r.name, address: r.address, createdAt: (r.createdAt as Date).toISOString() })));

    const changed = structuredClone(file);
    changed.otherServers = [
      { id: "fromfile1", name: "From file", address: "https://from-file.example.com", createdAt: "2026-12-01T00:00:00.000Z" },
      { id: "fromfile2", name: "This one", address: OWN, createdAt: "2026-12-01T00:00:00.000Z" }, // this server, as another one saw it
    ];
    const r = await svc.restoreDirectory(await encodeBackup(changed, PASS), PASS, null, await actor());
    expect(await list()).toEqual([{ name: "From file", address: "https://from-file.example.com" }]);
    expect((r as { otherServersSkipped?: number }).otherServersSkipped).toBe(1);

    const undo = (await decodeBackup(readFileSync(path.join(root, "directory", r.safetyFile)), PASS)) as DirectoryPayload;
    expect(undo.otherServers!.map((s) => s.name).sort()).toEqual(["East", "North"]);
    await svc.restoreDirectory(await encodeBackup(undo, PASS), PASS, null, await actor());
    expect((await list()).map((s) => s.name)).toEqual(["East", "North"]);
  }, T);

  it("an older logins backup (format 9, no list) leaves the list as it is", async () => {
    const svc = await import("../backup/service");
    const { encodeBackup } = await import("../backup/format");
    const older = structuredClone(await svc.directoryPayload()) as Partial<DirectoryPayload> & { format: number };
    delete older.otherServers;
    delete older.companyMoves; // card #613 3a: format 11 only
    older.format = 9;
    await svc.restoreDirectory(await encodeBackup(older, PASS), PASS, null, await actor());
    expect((await list()).map((s) => s.name)).toEqual(["East", "North"]);
  }, T);

  it("the server backup carries the list in its logins part", async () => {
    const { buildServerBackup } = await import("../backup/server-backup");
    const b = await buildServerBackup();
    expect(b.directory.format).toBe(11); // card #613 3a
    expect(b.directory.otherServers!.map((s) => s.name).sort()).toEqual(["East", "North"]);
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
    expect(await list()).toEqual([]);
    const r = await svc.restoreFirstRun(bytes, PASS, null);
    expect(r.kind).toBe("directory");
    expect(await list()).toEqual([{ name: "East", address: "https://east.example.com" }, { name: "North", address: "https://north.example.com" }]);
  }, 180_000);
});
