import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #613 slice 3c: the switch, and forwarding, on a REAL Postgres (a private embedded server; never the live
// database), with the real migrations and the app's real Prisma clients.
//   north/a     Alpha    north is frozen, then switched to "neo" on New Server
//   north/bravo Bravo    renamed from "b": its old address "north/b" is retired
//   south/c     Charlie  never moved
// lonly signs in only to north/a; ladmin to every schedule.

const st = vi.hoisted(() => ({ hdr: {} as Record<string, string>, user: "ladmin" as string | null }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(st.hdr), cookies: async () => ({ get: () => undefined }) }));
vi.mock("@/lib/auth", () => ({ auth: async () => (st.user ? { user: { id: st.user } } : null) }));

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const T = 60_000;
const NEW = "https://new.example.com";
let NORTH = "", SOUTH = "", A = "", B = "", C = "";
const savedDir = process.env.YOSCHED_BACKUP_DIR;

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}
const moveRow = async (companyId = NORTH) => (await q(`SELECT * FROM yosched_dir.company_moves WHERE "companyId" = $1`, [companyId])).rows[0];
const seen = async (companyId = NORTH) => ((await moveRow(companyId)).updatedAt as Date).toISOString();
async function errorOf(p: Promise<unknown>): Promise<Error | null> {
  try { await p; return null; } catch (e) { return e as Error; }
}
/** The address a thrown Next redirect leads to (or null when nothing was thrown). */
async function redirectOf(p: Promise<unknown>): Promise<string | null> {
  const e = await errorOf(p) as (Error & { digest?: string }) | null;
  if (!e) return null;
  if (!e.digest?.startsWith("NEXT_REDIRECT")) throw e;
  return e.digest.split(";")[2];
}
async function freeze(companyId = NORTH) {
  const { freezeCompany } = await import("@/lib/directory/company-moves");
  return freezeCompany(await actor(), { companyId, serverId: "os1" });
}
async function switchTo(slug: unknown, companyId = NORTH, who = "ladmin") {
  const { switchCompany } = await import("@/lib/directory/company-moves");
  return switchCompany(await actor(who), { companyId, toCompanySlug: slug, updatedAt: await seen(companyId) });
}
async function undoSwitch(companyId = NORTH) {
  const { undoSwitch: undo } = await import("@/lib/directory/company-moves");
  return undo(await actor(), { companyId, updatedAt: await seen(companyId) });
}
async function inSchedule<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const { runInScheduleId } = await import("@/lib/schedule-context");
  const { writeGate } = await import("@/lib/write-gate");
  return runInScheduleId(id, () => writeGate.shared(fn));
}
const page = (named: string, rest: string) => { st.hdr = { "x-yosched-schedule": named, "x-yosched-rest": rest }; };
const api = (named: string) => { st.hdr = { "x-yosched-schedule": named }; };

beforeAll(async () => {
  process.env.YOSCHED_BACKUP_DIR = mkdtempSync(path.join(tmpdir(), "ys-switch-613s3c-"));
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('ufirst', 'First', 'gadmin', true, 'ladmin', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt", "passwordHash") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now(), 'hash'),
    ('lco', 'user-3@example.com', 'Company Admin', false, now(), NULL),
    ('lonly', 'user-5@example.com', 'Only North', false, now(), 'hash')`);
  await q(`INSERT INTO yosched_dir.other_servers (id, name, address, "updatedAt") VALUES ('os1', 'New Server', $1, now())`, [NEW]);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
  const { createCompany, addCompanyAdmin } = await import("@/lib/directory/company-admin");
  const { provisionSchedule } = await import("@/lib/directory/provision");
  const { renameSchedule } = await import("@/lib/directory/rename");
  NORTH = (await createCompany(await actor(), { name: "North", slug: "north" })).id;
  SOUTH = (await createCompany(await actor(), { name: "South", slug: "south" })).id;
  await addCompanyAdmin(await actor(), NORTH, "user-3@example.com");
  A = (await provisionSchedule({ companyId: NORTH, name: "Alpha", slug: "a", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  B = (await provisionSchedule({ companyId: NORTH, name: "Bravo", slug: "b", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  C = (await provisionSchedule({ companyId: SOUTH, name: "Charlie", slug: "c", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  await renameSchedule(await actor(), { scheduleId: B, name: "Bravo", slug: "bravo" });
  const g = (await q(`SELECT id FROM "s_${A}".groups ORDER BY level DESC LIMIT 1`)).rows[0].id;
  await q(`INSERT INTO "s_${A}".users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES ('uonly', 'Only North', $1, true, 'lonly', now())`, [g]);
}, 240_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
  if (savedDir === undefined) delete process.env.YOSCHED_BACKUP_DIR; else process.env.YOSCHED_BACKUP_DIR = savedDir;
}, 60_000);

describe("card #613 3c: the switch", () => {
  it("only while frozen: a company that isn't frozen is refused (409 not frozen: 404), and nothing is written", async () => {
    const { switchCompany } = await import("@/lib/directory/company-moves");
    const e = await errorOf(switchCompany(await actor(), { companyId: NORTH, toCompanySlug: "neo", updatedAt: new Date().toISOString() }));
    expect(e).toMatchObject({ status: 404 });
    expect(await moveRow()).toBeUndefined();
  }, T);

  it("a server administrator only; the slug follows the company address rule (400); a stale tab is 409", async () => {
    await freeze();
    const { NotServerAdminError } = await import("@/lib/directory/dir-write");
    expect(await errorOf(switchTo("neo", NORTH, "lco"))).toBeInstanceOf(NotServerAdminError);
    for (const bad of ["", "Neo", "-neo", "neo/x", "a".repeat(64), "admin", "login", "servers", 5, null]) {
      expect(await errorOf(switchTo(bad))).toMatchObject({ status: 400 });
    }
    const { switchCompany } = await import("@/lib/directory/company-moves");
    expect(await errorOf(switchCompany(await actor(), { companyId: NORTH, toCompanySlug: "neo", updatedAt: "2020-01-01T00:00:00.000Z" }))).toMatchObject({ status: 409 });
    const row = await moveRow();
    expect(row.movedAt).toBeNull();
    expect(row.toCompanySlug).toBeNull();
  }, T);

  it("sets the new address and the time; twice is 409; Unfreeze is refused until the switch is undone", async () => {
    const before = Date.now();
    await switchTo("neo");
    const row = await moveRow();
    expect(row.toCompanySlug).toBe("neo");
    expect((row.movedAt as Date).getTime()).toBeGreaterThanOrEqual(before - 1000);
    expect(await errorOf(switchTo("neo"))).toMatchObject({ status: 409 });
    const { unfreezeCompany, listCompanyMoves } = await import("@/lib/directory/company-moves");
    expect(await errorOf(unfreezeCompany(await actor(), { companyId: NORTH, updatedAt: await seen() }))).toMatchObject({ status: 409 });
    const m = (await listCompanyMoves()).get(NORTH)!;
    expect(m).toMatchObject({ switched: true, toCompanySlug: "neo", toName: "New Server", toAddress: NEW });
  }, T);
});

describe("card #613 3c: forwarding a switched company", () => {
  it("forward targets: a live address, a retired address, a deep path with a query; never another company", async () => {
    const { movedForwardTarget } = await import("@/lib/directory/addresses");
    expect(await movedForwardTarget("north", "a", "/")).toBe(`${NEW}/yosched/neo/a`);
    expect(await movedForwardTarget("north", "b", "/")).toBe(`${NEW}/yosched/neo/bravo`);
    expect(await movedForwardTarget("north", "bravo", "/staff/x?month=2026-12&y=1")).toBe(`${NEW}/yosched/neo/bravo/staff/x?month=2026-12&y=1`);
    expect(await movedForwardTarget("south", "c", "/")).toBeNull();
    expect(await movedForwardTarget("north", "nope", "/")).toBeNull();
    expect(await movedForwardTarget("nowhere", "a", "/")).toBeNull();
  }, T);

  it("a signed-in page at a live or a retired address forwards to the new server", async () => {
    const { getPageSession } = await import("@/lib/auth-guard");
    const { forgetScheduleList } = await import("@/lib/directory/schedules");
    forgetScheduleList();
    page("north/a", "/staff?x=1");
    expect(await redirectOf(getPageSession())).toBe(`${NEW}/yosched/neo/a/staff?x=1`);
    page("north/b", "/");
    expect(await redirectOf(getPageSession())).toBe(`${NEW}/yosched/neo/bravo`);
    page("south/c", "/");
    expect(await redirectOf(getPageSession())).toBeNull();
  }, T);

  it("a signed-out visitor: the sign-in page forwards a callback address of a switched company, and only that", async () => {
    const Login = (await import("@/app/login/page")).default;
    expect(await redirectOf(Login({ searchParams: Promise.resolve({ callbackUrl: "/north/b/requests" }) }))).toBe(`${NEW}/yosched/neo/bravo/requests`);
    expect(await redirectOf(Login({ searchParams: Promise.resolve({ callbackUrl: "/north/a" }) }))).toBe(`${NEW}/yosched/neo/a`);
    expect(await redirectOf(Login({ searchParams: Promise.resolve({ callbackUrl: "/north/a/staff?month=2026-12#top" }) }))).toBe(`${NEW}/yosched/neo/a/staff?month=2026-12`);
    for (const cb of ["/south/c/staff", "/admin", "/north/a/api", "/north/a/api/settings/time-zone", "//evil.example.com/north/a", "https://evil.example.com/north/a", undefined]) {
      expect(await redirectOf(Login({ searchParams: Promise.resolve(cb === undefined ? {} : { callbackUrl: cb }) }))).toBeNull();
    }
  }, T);

  it("an API call gets 410 with the new address, before any work; another company's call still works", async () => {
    const { gated } = await import("@/lib/write-gate");
    const { CompanyMovedError } = await import("@/lib/directory/moving-errors");
    let ran = 0;
    const h = gated(async () => { ran++; return new Response("ok"); });
    api("north/a");
    const r = await h();
    expect(r.status).toBe(410);
    expect((await r.json()).error).toBe(`This company moved to New Server (${NEW}). Reload the page.`);
    expect(ran).toBe(0);
    // A request that resolved its schedule before the switch is refused once it holds the gate.
    expect(await errorOf(inSchedule(A, async () => { ran++; }))).toBeInstanceOf(CompanyMovedError);
    expect(ran).toBe(0);
    api("south/c");
    expect((await h()).status).toBe(200);
    expect(ran).toBe(1);
  }, T);

  it("/go skips the switched company; a person whose only schedules moved is told where", async () => {
    const { goSchedules } = await import("@/lib/directory/company-moves");
    const all = await goSchedules("ladmin");
    // ladmin also opens the harness's first schedule ("main"); never north's.
    expect(all.mine.map((s) => s.slug).sort()).toEqual(["c", "main"]);
    expect(all.movedTo).toEqual([{ toName: "New Server", href: `${NEW}/yosched/neo/schedules` }]);
    const only = await goSchedules("lonly");
    expect(only.mine).toEqual([]);
    expect(only.movedTo).toEqual([{ toName: "New Server", href: `${NEW}/yosched/neo/schedules` }]);
  }, T);

  it("automatic backups skip the switched company's schedules and the company itself", async () => {
    const { schedulesToBackUp } = await import("@/lib/backup/auto-service");
    const { companiesToBackUp } = await import("@/lib/backup/company-auto");
    const ids = (await schedulesToBackUp()).map((s) => s.id);
    expect(ids).toContain(C);
    expect(ids).not.toContain(A);
    expect(ids).not.toContain(B);
    const cos = await companiesToBackUp();
    expect(cos).toContain(SOUTH);
    expect(cos).not.toContain(NORTH);
  }, T);

  it("the server's backup carries the switched move", async () => {
    const svc = await import("@/lib/backup/service");
    const { validateCompanyMovesPart } = await import("@/lib/backup/company-moves-part");
    const file = await svc.directoryPayload();
    const m = file.companyMoves!.find((x) => x.companyId === NORTH)!;
    expect(m).toMatchObject({ toCompanySlug: "neo", toName: "New Server", toAddress: NEW });
    expect(m.movedAt).toBe(((await moveRow()).movedAt as Date).toISOString());
    expect(() => validateCompanyMovesPart(file)).not.toThrow();
  }, T);
});

describe("card #613 3c: undo the switch", () => {
  it("goes back to frozen: pages and reads work again, writes are still refused, and Unfreeze works", async () => {
    await undoSwitch();
    const row = await moveRow();
    expect(row.toCompanySlug).toBeNull();
    expect(row.movedAt).toBeNull();
    expect(await errorOf(undoSwitch())).toMatchObject({ status: 409 });
    const { getPageSession } = await import("@/lib/auth-guard");
    page("north/a", "/");
    expect(await redirectOf(getPageSession())).toBeNull();
    const { prisma } = await import("@/lib/prisma");
    const { CompanyMovingError } = await import("@/lib/directory/moving-errors");
    expect(await inSchedule(A, () => prisma.group.count())).toBeGreaterThan(0);
    expect(await errorOf(inSchedule(A, () => prisma.group.create({ data: { name: "New group", permissions: [], level: 1 } })))).toBeInstanceOf(CompanyMovingError);
    const { goSchedules } = await import("@/lib/directory/company-moves");
    expect((await goSchedules("lonly")).mine.map((s) => s.slug)).toEqual(["a"]);
    const { unfreezeCompany } = await import("@/lib/directory/company-moves");
    await unfreezeCompany(await actor(), { companyId: NORTH, updatedAt: await seen() });
    expect(await moveRow()).toBeUndefined();
  }, T);
});
