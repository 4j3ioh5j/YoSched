import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #613 slice 3a: freezing a company for its move to another server, on a REAL Postgres (a private embedded
// server; never the live database), with the real migrations and the app's real Prisma clients.
//   main/main   the first schedule (company "main")
//   north/a     Alpha    north is frozen below; lco administers it
//   north/b     Bravo
//   south/c     Charlie  never frozen: it keeps working while north is frozen

const st = vi.hoisted(() => ({ hdr: {} as Record<string, string> }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(st.hdr) }));

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const T = 60_000;
let NORTH = "", SOUTH = "", A = "", B = "", C = "";
const savedDir = process.env.YOSCHED_BACKUP_DIR;

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}
const moveRow = async (companyId: string) => (await q(`SELECT * FROM yosched_dir.company_moves WHERE "companyId" = $1`, [companyId])).rows[0];
async function freeze(companyId = NORTH) {
  const { freezeCompany } = await import("@/lib/directory/company-moves");
  return freezeCompany(await actor(), { companyId, serverId: "os1" });
}
async function unfreeze(companyId = NORTH) {
  const { unfreezeCompany } = await import("@/lib/directory/company-moves");
  const r = await moveRow(companyId);
  if (r) await unfreezeCompany(await actor(), { companyId, updatedAt: (r.updatedAt as Date).toISOString() });
}
/** The error a promise rejects with (or null). */
async function errorOf(p: Promise<unknown>): Promise<Error | null> {
  try { await p; return null; } catch (e) { return e as Error; }
}
async function inSchedule<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { writeGate } = await import("@/lib/write-gate");
  return runInScheduleId(id, () => writeGate.shared(fn));
}
const groupCount = async (id: string) => Number((await q(`SELECT count(*) FROM "s_${id}".groups`)).rows[0].count);

beforeAll(async () => {
  process.env.YOSCHED_BACKUP_DIR = mkdtempSync(path.join(tmpdir(), "ys-moves-613s3a-"));
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt", "passwordHash") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now(), 'hash'),
    ('lco', 'user-3@example.com', 'Company Admin', false, now(), NULL),
    ('lplain', 'user-4@example.com', 'Plain', false, now(), NULL)`);
  await q(`INSERT INTO yosched_dir.other_servers (id, name, address, "updatedAt") VALUES ('os1', 'New Server', 'https://new.example.com', now())`);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
  const { createCompany, addCompanyAdmin } = await import("@/lib/directory/company-admin");
  const { provisionSchedule } = await import("@/lib/directory/provision");
  NORTH = (await createCompany(await actor(), { name: "North", slug: "north" })).id;
  SOUTH = (await createCompany(await actor(), { name: "South", slug: "south" })).id;
  await addCompanyAdmin(await actor(), NORTH, "user-3@example.com");
  A = (await provisionSchedule({ companyId: NORTH, name: "Alpha", slug: "a", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  B = (await provisionSchedule({ companyId: NORTH, name: "Bravo", slug: "b", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  C = (await provisionSchedule({ companyId: SOUTH, name: "Charlie", slug: "c", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
}, 240_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
  if (savedDir === undefined) delete process.env.YOSCHED_BACKUP_DIR; else process.env.YOSCHED_BACKUP_DIR = savedDir;
}, 60_000);

describe("card #613 3a: freeze and unfreeze", () => {
  it("only a server administrator; an unknown server or company is 404; twice is 409; a stale unfreeze is 409", async () => {
    const { freezeCompany, unfreezeCompany, MoveError } = await import("@/lib/directory/company-moves");
    const { NotServerAdminError } = await import("@/lib/directory/dir-write");
    expect(await errorOf(freezeCompany(await actor("lco"), { companyId: NORTH, serverId: "os1" }))).toBeInstanceOf(NotServerAdminError);
    expect(await moveRow(NORTH)).toBeUndefined();
    expect(await errorOf(freezeCompany(await actor(), { companyId: NORTH, serverId: "nope" }))).toMatchObject({ status: 404 });
    expect(await errorOf(freezeCompany(await actor(), { companyId: "cnope", serverId: "os1" }))).toMatchObject({ status: 404 });
    expect(await errorOf(freezeCompany(await actor(), { companyId: 5, serverId: "os1" }))).toMatchObject({ status: 400 });
    await freeze();
    const row = await moveRow(NORTH);
    expect(row).toMatchObject({ toName: "New Server", toAddress: "https://new.example.com", toCompanySlug: null, movedAt: null });
    const again = await errorOf(freeze());
    expect(again).toBeInstanceOf(MoveError);
    expect(again).toMatchObject({ status: 409 });
    expect(await errorOf(unfreezeCompany(await actor(), { companyId: NORTH, updatedAt: "2020-01-01T00:00:00.000Z" }))).toMatchObject({ status: 409 });
    expect(await errorOf(unfreezeCompany(await actor("lco"), { companyId: NORTH, updatedAt: (row.updatedAt as Date).toISOString() }))).toBeInstanceOf(NotServerAdminError);
    await unfreeze();
    expect(await moveRow(NORTH)).toBeUndefined();
    expect(await errorOf(unfreezeCompany(await actor(), { companyId: NORTH, updatedAt: (row.updatedAt as Date).toISOString() }))).toMatchObject({ status: 404 });
    // A snapshot: editing the other server later changes nothing about a move in progress.
    await freeze();
    await q(`UPDATE yosched_dir.other_servers SET name = 'Renamed' WHERE id = 'os1'`);
    expect((await moveRow(NORTH)).toName).toBe("New Server");
    await q(`UPDATE yosched_dir.other_servers SET name = 'New Server' WHERE id = 'os1'`);
    await unfreeze();
  }, T);

  it("a schedule still being made in the company: 409, and nothing is frozen", async () => {
    await q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ('sprov00000000000000000000', $1, 'p', 'P', 's_sprov00000000000000000000', 'provisioning', now())`, [NORTH]);
    try {
      expect(await errorOf(freeze())).toMatchObject({ status: 409 });
      expect(await moveRow(NORTH)).toBeUndefined();
    } finally {
      await q(`DELETE FROM yosched_dir.schedules WHERE id = 'sprov00000000000000000000'`);
    }
  }, T);
});

describe("card #613 3a: a frozen company's schedule data", () => {
  beforeAll(async () => { await freeze(); }, T);
  afterAll(async () => { await unfreeze(); }, T);

  it("a write is refused (423) and writes nothing; a read works; another company's schedule still writes", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { CompanyMovingError } = await import("@/lib/directory/moving-errors");
    const before = await groupCount(A);
    const e = await errorOf(inSchedule(A, () => prisma.group.create({ data: { name: "X", permissions: [], level: 1 } })));
    expect(e).toBeInstanceOf(CompanyMovingError);
    expect(e).toMatchObject({ status: 423, message: "This company is moving to New Server. Changes are paused until the move is finished." });
    expect(await groupCount(A)).toBe(before);
    expect(await inSchedule(A, () => prisma.group.count())).toBe(before);
    const raw = await errorOf(inSchedule(B, () => prisma.$executeRawUnsafe(`UPDATE "groups" SET "level" = "level"`)));
    expect(raw).toBeInstanceOf(CompanyMovingError);
    const tx = await errorOf(inSchedule(A, () => prisma.$transaction(async (t) => { await t.group.findMany(); await t.group.updateMany({ data: { level: 2 } }); })));
    expect(tx).toBeInstanceOf(CompanyMovingError);
    const c0 = await groupCount(C);
    await inSchedule(C, () => prisma.group.create({ data: { name: "Fine", permissions: [], level: 1 } }));
    expect(await groupCount(C)).toBe(c0 + 1);
  }, T);

  it("a route that catches the refusal and answers otherwise still answers 423 with the sentence", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { gated } = await import("@/lib/write-gate");
    st.hdr = { "x-yosched-schedule": "north/a" };
    try {
      const handler = gated(async () => {
        try { await prisma.group.create({ data: { name: "Y", permissions: [], level: 1 } }); } catch { return new Response("failed", { status: 500 }); }
        return new Response("ok");
      });
      const res = await handler();
      expect(res.status).toBe(423);
      expect(await res.json()).toMatchObject({ error: "This company is moving to New Server. Changes are paused until the move is finished." });
    } finally { st.hdr = {}; }
  }, T);

  it("a backup of a frozen schedule succeeds and records its mark (backup marks)", async () => {
    const { runInScheduleId } = await import("@/lib/schedule-context");
    const { createBackup } = await import("@/lib/backup/service");
    const r = await runInScheduleId(A, () => createBackup("a long enough passphrase"));
    expect(r.bytes.length).toBeGreaterThan(0);
    const mark = (await q(`SELECT "lastBackupAt" FROM "s_${A}".backup_status WHERE id = 'default'`)).rows[0];
    expect(new Date(mark.lastBackupAt).getTime()).toBe(r.createdAt.getTime());
  }, T);

  it("a direct gate holder (manage access) is refused", async () => {
    const { changeAccess } = await import("@/lib/directory/access");
    const { CompanyMovingError } = await import("@/lib/directory/moving-errors");
    const group = (await q(`SELECT id FROM "s_${A}".groups WHERE name = 'Admin'`)).rows[0].id as string;
    const e = await errorOf(changeAccess(await actor(), { scheduleId: A, action: "grant", targetLoginId: "lplain", groupId: group }));
    expect(e).toBeInstanceOf(CompanyMovingError);
    expect((await q(`SELECT count(*) FROM "s_${A}".users WHERE "loginId" = 'lplain'`)).rows[0].count).toBe("0");
  }, T);
});

describe("card #613 3a: the directory writers of a frozen company", () => {
  it("each is refused (423) while frozen and works again after unfreeze", async () => {
    const { CompanyMovingError } = await import("@/lib/directory/moving-errors");
    const { addCompanyAdmin, removeCompanyAdmin } = await import("@/lib/directory/company-admin");
    const { renameCompany, renameSchedule } = await import("@/lib/directory/rename");
    const { deleteSchedule, deleteCompany, restoreSchedule } = await import("@/lib/directory/delete");
    const { eraseSchedule } = await import("@/lib/directory/erase");
    const { provisionSchedule } = await import("@/lib/directory/provision");
    await freeze();
    const snap = async () => (await q(`SELECT
      (SELECT json_agg(c ORDER BY c.id) FROM yosched_dir.companies c) AS c,
      (SELECT json_agg(s ORDER BY s.id) FROM yosched_dir.schedules s) AS s,
      (SELECT json_agg(a ORDER BY a."companyId", a."loginId") FROM yosched_dir.company_admins a) AS a`)).rows[0];
    const before = await snap();
    const refused = [
      ["addCompanyAdmin", async () => addCompanyAdmin(await actor(), NORTH, "user-4@example.com")],
      ["removeCompanyAdmin", async () => removeCompanyAdmin(await actor(), NORTH, "lco")],
      ["renameCompany", async () => renameCompany(await actor(), { companyId: NORTH, name: "North 2", slug: "north2" })],
      ["renameSchedule", async () => renameSchedule(await actor(), { scheduleId: A, name: "Alpha 2", slug: "a2" })],
      ["deleteSchedule", async () => deleteSchedule(await actor(), { scheduleId: B, confirmName: "Bravo" })],
      ["deleteCompany", async () => deleteCompany(await actor(), { companyId: NORTH, confirmName: "North" })],
      ["provisionSchedule", async () => provisionSchedule({ companyId: NORTH, name: "Delta", slug: "d", creator: { loginId: "ladmin", name: "Server Admin" } })],
    ] as const;
    // Each call starts only when its turn comes, so no refusal is left unawaited.
    for (const [name, call] of refused) {
      const e = await errorOf(call());
      expect([name, e?.constructor.name]).toEqual([name, "CompanyMovingError"]);
      expect(e).toBeInstanceOf(CompanyMovingError);
    }
    // Nothing changed: a refused new schedule was removed again (its cleanup).
    expect(await snap()).toEqual(before);
    expect((await q(`SELECT count(*) FROM yosched_dir.schedules WHERE slug = 'd'`)).rows[0].count).toBe("0");
    // A schedule deleted before the freeze can't be restored, nor erased, while frozen either.
    await unfreeze();
    await deleteSchedule(await actor(), { scheduleId: B, confirmName: "Bravo" });
    await freeze();
    expect(await errorOf(restoreSchedule(await actor(), { scheduleId: B }))).toBeInstanceOf(CompanyMovingError);
    expect(await errorOf(eraseSchedule(await actor(), { scheduleId: B, confirmName: "Bravo" }))).toBeInstanceOf(CompanyMovingError);
    // Another company is never affected.
    await renameCompany(await actor(), { companyId: SOUTH, name: "South", slug: "south-x" });
    await unfreeze();
    await restoreSchedule(await actor(), { scheduleId: B });
    await addCompanyAdmin(await actor(), NORTH, "user-4@example.com");
    await removeCompanyAdmin(await actor(), NORTH, "lplain");
    await renameCompany(await actor(), { companyId: NORTH, name: "North", slug: "north" });
    await renameSchedule(await actor(), { scheduleId: A, name: "Alpha", slug: "a" });
    const d = await provisionSchedule({ companyId: NORTH, name: "Delta", slug: "d", creator: { loginId: "ladmin", name: "Server Admin" } });
    await deleteSchedule(await actor(), { scheduleId: d.id, confirmName: "Delta" });
  }, 180_000);
});

describe("card #613 3a: races", () => {
  it("a write holding its gate makes the freeze wait; the write lands, and a write after the freeze is refused", async () => {
    const { prisma } = await import("@/lib/prisma");
    const { CompanyMovingError } = await import("@/lib/directory/moving-errors");
    let release!: () => void;
    const held = new Promise<void>((r) => { release = r; });
    let entered!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const before = await groupCount(A);
    const write = inSchedule(A, async () => { entered(); await held; return prisma.group.create({ data: { name: "Raced", permissions: [], level: 1 } }); });
    await inside;
    let frozen = false;
    const f = freeze().then(() => { frozen = true; });
    // The freeze is waiting for the gate: no row yet, however long the write holds it.
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
    expect(frozen).toBe(false);
    expect(await moveRow(NORTH)).toBeUndefined();
    release();
    await write;
    await f;
    expect(await groupCount(A)).toBe(before + 1);
    expect(await errorOf(inSchedule(A, () => prisma.group.create({ data: { name: "After", permissions: [], level: 1 } })))).toBeInstanceOf(CompanyMovingError);
    await unfreeze();
  }, T);

  it("a provisioning flip that starts while a freeze is uncommitted waits, then is refused", async () => {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { CompanyMovingError } = await import("@/lib/directory/moving-errors");
    const { COMPANY_MOVES_CHANGE_LOCK_SQL } = await import("@/lib/directory/company-moves");
    const c = pg.newClient();
    await c.connect();
    try {
      await c.query("BEGIN");
      await c.query(COMPANY_MOVES_CHANGE_LOCK_SQL);
      await c.query(`INSERT INTO yosched_dir.company_moves ("companyId", "toName", "toAddress") VALUES ($1, 'New Server', 'https://new.example.com')`, [NORTH]);
      const p = errorOf(provisionSchedule({ companyId: NORTH, name: "Echo", slug: "e", creator: { loginId: "ladmin", name: "Server Admin" } }));
      // Wait until the flip is blocked on the company_moves lock (pg_locks), never on a timer.
      for (let i = 0; i < 600; i++) {
        const w = await q(`SELECT 1 FROM pg_locks l JOIN pg_class r ON r.oid = l.relation WHERE NOT l.granted AND r.relname = 'company_moves'`);
        if (w.rowCount) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect((await q(`SELECT 1 FROM pg_locks l JOIN pg_class r ON r.oid = l.relation WHERE NOT l.granted AND r.relname = 'company_moves'`)).rowCount).toBe(1);
      await c.query("COMMIT");
      expect(await p).toBeInstanceOf(CompanyMovingError);
      expect((await q(`SELECT count(*) FROM yosched_dir.schedules WHERE slug = 'e'`)).rows[0].count).toBe("0");
    } finally {
      await c.query("ROLLBACK").catch(() => {});
      await c.end();
      await q(`DELETE FROM yosched_dir.company_moves WHERE "companyId" = $1`, [NORTH]);
    }
  }, T);
});
