import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #719 slice 2b: erase for good. A server administrator erases a deleted schedule (or a deleted
// company): its storage area is dropped, its row stays as a tombstone that keeps every address. On a REAL
// Postgres (a private embedded server; never the live database), the real migrations and triggers, the
// app's real Prisma clients.
//   main/main      the first schedule (never erasable, nor its company)
//   north/alpha    A, renamed from "a" (a retired address), deleted and erased in T3
//   north/b        B (open: lboth's and lab's)
//   north/d        D (people for the preview)
//   south/c        C
//   gone/*         G1 (deleted alone), G2 (deleted with the company), G3 (erased alone) — T8
//   part/*         P1, P2 — a company erase that stops part way (T8)
//   north/e, x, y, z  concurrency targets (T10)

const st = vi.hoisted(() => ({ hdr: {} as Record<string, string> }));
vi.mock("next/headers", () => ({ headers: async () => new Headers(st.hdr) }));

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const MAIN = "smain0000000000000000000";
const MAIN_CO = "cmain0000000000000000000";
const ids: Record<string, string> = {};
const co: Record<string, string> = {};

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}
const row = async (id: string) => (await q(`SELECT status, "deletedAt", "deletedWithCompany", "erasedAt" FROM yosched_dir.schedules WHERE id = $1`, [id])).rows[0];
const coRow = async (id: string) => (await q(`SELECT status, "deletedAt", "erasedAt" FROM yosched_dir.companies WHERE id = $1`, [id])).rows[0];
const schemaThere = async (id: string) => (await q(`SELECT to_regnamespace($1) IS NOT NULL AS t`, [`s_${id}`])).rows[0].t as boolean;
const addresses = async (id: string) => (await q(`SELECT "companyId", slug, live FROM yosched_dir.schedule_addresses WHERE "scheduleId" = $1 ORDER BY slug`, [id])).rows;
async function addUser(scheduleId: string, loginId: string, group: string) {
  const s = `s_${scheduleId}`;
  await q(`INSERT INTO "${s}".users (id, name, "groupId", "loginId", "isActive", "updatedAt")
    SELECT $1, $2, g.id, $2, true, now() FROM "${s}".groups g WHERE g.name = $3`, [`u_${loginId}`.slice(0, 40), loginId, group]);
}
async function make(key: string, company: string, name: string, slug: string) {
  const { provisionSchedule } = await import("@/lib/directory/provision");
  ids[key] = (await provisionSchedule({ companyId: co[company], name, slug, creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  return ids[key];
}
const del = async (key: string, name: string) => (await import("@/lib/directory/delete")).deleteSchedule(await actor(), { scheduleId: ids[key], confirmName: name });
const erase = async (key: string, name: string, hooks = {}) => (await import("@/lib/directory/erase")).eraseSchedule(await actor(), { scheduleId: ids[key], confirmName: name }, hooks);
/** Objects in a schema: tables, functions, triggers. */
const objects = async (schema: string) => (await q(`SELECT
    (SELECT count(*)::int FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1) AS rel,
    (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = $1) AS fn,
    (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1) AS trg`, [schema])).rows[0];
const later = () => { let open!: () => void; const p = new Promise<void>((r) => { open = r; }); return { p, open }; };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeAll(async () => {
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES
      ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now()), ('gstaff', 'Staff', ARRAY['schedule:view'], 1, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES
      ('ufirst', 'First', 'gadmin', true, 'ladmin', now()), ('uboth', 'Both', 'gstaff', true, 'lboth', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt", "passwordHash") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now(), 'hash'),
    ('lco', 'user-3@example.com', 'Company Admin', false, now(), NULL),
    ('lplain', 'user-4@example.com', 'Plain', false, now(), NULL),
    ('lonly', 'user-5@example.com', 'Only Alpha', false, now(), NULL),
    ('lboth', 'user-6@example.com', 'Both', false, now(), NULL),
    ('lonlyd', 'user-7@example.com', 'Only Delta', false, now(), NULL),
    ('lrole', 'user-8@example.com', 'Role Holder', false, now(), NULL),
    ('lgone', 'user-9@example.com', 'Only Gone', false, now(), NULL),
    ('lgadm', 'user-10@example.com', 'Gone Admin', false, now(), NULL),
    ('lx', 'user-11@example.com', 'Reach', false, now(), NULL)`);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null);
  const { createCompany, addCompanyAdmin } = await import("@/lib/directory/company-admin");
  for (const [k, name] of [["north", "North"], ["south", "South"], ["gone", "Gone"], ["part", "Part"]]) co[k] = (await createCompany(await actor(), { name, slug: k })).id;
  await addCompanyAdmin(await actor(), co.north, "user-3@example.com");
  await addCompanyAdmin(await actor(), co.south, "user-8@example.com");
  await addCompanyAdmin(await actor(), co.gone, "user-10@example.com");
  await make("A", "north", "Alpha", "a");
  await make("B", "north", "Bravo", "b");
  await make("C", "south", "Charlie", "c");
  await make("D", "north", "Delta", "d");
  for (const [k, n] of [["G1", "Gone One"], ["G2", "Gone Two"], ["G3", "Gone Three"]]) await make(k, "gone", n, k.toLowerCase());
  await make("P1", "part", "Part One", "p1");
  await make("P2", "part", "Part Two", "p2");
  await make("E", "north", "Echo", "e");
  await make("X", "north", "Xray", "x");
  await make("Y", "north", "Yankee", "y");
  await make("Z", "north", "Zulu", "z");
  await addUser(ids.A, "lonly", "Staff");
  await addUser(ids.B, "lboth", "Staff");
  await addUser(ids.D, "lboth", "Staff");
  await addUser(ids.D, "lonlyd", "Staff");
  await addUser(ids.D, "lrole", "Staff");
  await addUser(ids.G2, "lgone", "Staff");
  const { renameSchedule } = await import("@/lib/directory/rename");
  await renameSchedule(await actor(), { scheduleId: ids.A, name: "Alpha", slug: "alpha" }); // "a" stays reserved for A
}, 600_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

describe("T1: refusals change nothing", () => {
  it("not deleted, not a server administrator, a stale session, a wrong name, its company deleted, an unfinished rebuild", async () => {
    const e = await import("@/lib/directory/erase");
    const { NotServerAdminError, SessionEndedError } = await import("@/lib/directory/dir-write");
    const { deleteCompany, restoreCompany } = await import("@/lib/directory/delete");
    await expect(erase("A", "Alpha")).rejects.toMatchObject({ status: 409, message: e.SCHEDULE_NOT_DELETED_FOR_ERASE });
    await del("A", "Alpha");
    await expect(e.eraseSchedule(await actor("lco"), { scheduleId: ids.A, confirmName: "Alpha" })).rejects.toBeInstanceOf(NotServerAdminError); // a company administrator
    await expect(e.eraseSchedule(await actor("lplain"), { scheduleId: ids.A, confirmName: "Alpha" })).rejects.toBeInstanceOf(NotServerAdminError);
    await expect(e.eraseSchedule({ ...(await actor()), sv: -1 }, { scheduleId: ids.A, confirmName: "Alpha" })).rejects.toBeInstanceOf(SessionEndedError);
    await expect(erase("A", "alpha")).rejects.toMatchObject({ status: 400, message: e.CONFIRM_ERASE_SCHEDULE });
    await expect(erase("A", undefined as never)).rejects.toMatchObject({ status: 400 });
    await expect(e.eraseSchedule(await actor(), { scheduleId: "nosuch", confirmName: "x" })).rejects.toMatchObject({ status: 400 });
    // Its company deleted: erase or restore the company.
    await deleteCompany(await actor(), { companyId: co.south, confirmName: "South" });
    await expect(erase("C", "Charlie")).rejects.toMatchObject({ status: 409, message: e.ITS_COMPANY_DELETED });
    await restoreCompany(await actor(), { companyId: co.south });
    // An unfinished rebuild.
    await q(`UPDATE yosched_dir.schedules SET status = 'rebuilding', "deletedAt" = now() WHERE id = $1`, [ids.Z]);
    await expect(erase("Z", "Zulu")).rejects.toMatchObject({ status: 409, message: e.UNFINISHED_REBUILD });
    await q(`UPDATE yosched_dir.schedules SET status = 'ready', "deletedAt" = NULL WHERE id = $1`, [ids.Z]);
    for (const k of ["A", "C", "Z"]) {
      expect(await schemaThere(ids[k])).toBe(true);
      expect((await row(ids[k])).status).toBe("ready");
    }
  }, 60_000);
});

describe("T2: the first schedule and its company", () => {
  it("the app refuses (409); the database refuses every writer; a tombstone can't come back or go", async () => {
    const e = await import("@/lib/directory/erase");
    await expect(e.eraseSchedule(await actor(), { scheduleId: MAIN, confirmName: "Main" })).rejects.toMatchObject({ status: 409, message: e.FIRST_SCHEDULE_UNERASABLE });
    await expect(e.eraseCompany(await actor(), { companyId: MAIN_CO, confirmName: "Main" })).rejects.toMatchObject({ status: 409, message: e.FIRST_COMPANY_UNERASABLE });
    await expect(q(`UPDATE yosched_dir.schedules SET status = 'erased', "erasedAt" = now() WHERE id = $1`, [MAIN])).rejects.toMatchObject({ code: "P0720" });
    await expect(q(`UPDATE yosched_dir.schedules SET status = 'erased', "erasedAt" = now(), "deletedAt" = now() WHERE id = $1`, [MAIN])).rejects.toMatchObject({ code: expect.stringMatching(/^P07(19|20)$/) });
    await expect(q(`UPDATE yosched_dir.companies SET status = 'erased', "erasedAt" = now(), "deletedAt" = now() WHERE id = $1`, [MAIN_CO])).rejects.toMatchObject({ code: expect.stringMatching(/^P07(19|20)$/) });
    // Not deleted: refused (an erased row is always deleted).
    await expect(q(`UPDATE yosched_dir.schedules SET status = 'erased', "erasedAt" = now() WHERE id = $1`, [ids.B])).rejects.toMatchObject({ code: "P0720" });
    // A company is erased only after all its schedules.
    await expect(q(`UPDATE yosched_dir.companies SET status = 'erased', "erasedAt" = now(), "deletedAt" = now() WHERE id = $1`, [co.north])).rejects.toMatchObject({ code: "P0720" });
    expect((await row(MAIN)).status).toBe("ready");
    expect((await coRow(MAIN_CO)).status).toBe("active");
  }, 60_000);
});

describe("T3: erasing a schedule", () => {
  it("drops its storage area only; the row stays a tombstone with every address; nothing else changes", async () => {
    const { manageOverview } = await import("@/lib/directory/manage-overview");
    const others = ["public", "yosched_dir", `s_${ids.B}`, `s_${ids.C}`];
    const before = await Promise.all(others.map(objects));
    const addrBefore = await addresses(ids.A);
    expect(addrBefore.map((a: { slug: string }) => a.slug)).toEqual(["a", "alpha"]);
    const deletedAt = (await row(ids.A)).deletedAt as Date;
    let locks = -1, budget = 0;
    await erase("A", " Alpha ", {
      beforeCommit: async (c: import("pg").Client) => {
        locks = (await c.query(`SELECT count(*)::int n FROM pg_locks WHERE pid = pg_backend_pid()`)).rows[0].n;
        budget = (await c.query(`SELECT current_setting('max_locks_per_transaction')::int * (current_setting('max_connections')::int + current_setting('max_prepared_transactions')::int) AS b`)).rows[0].b;
      },
    });
    console.log(`T3: one schedule's erase held ${locks} locks; the server's shared lock table holds ${budget}`);
    expect(locks).toBeGreaterThan(50); // the DROP really took the schema's tables
    expect(locks).toBeLessThan(budget / 4);
    expect(await schemaThere(ids.A)).toBe(false);
    const r = await row(ids.A);
    expect(r.status).toBe("erased");
    expect(r.erasedAt).toBeInstanceOf(Date);
    expect(r.deletedAt).toEqual(deletedAt);
    expect(await addresses(ids.A)).toEqual(addrBefore);
    expect(await Promise.all(others.map(objects))).toEqual(before);
    expect(await schemaThere(ids.B)).toBe(true);
    expect((await q(`SELECT count(*)::int n FROM "s_${ids.B}".users`)).rows[0].n).toBeGreaterThan(0);
    const sa = await manageOverview("ladmin", { serverAdmin: true });
    expect(sa.deleted.map((d) => d.id)).not.toContain(ids.A);
  }, 120_000);
});

describe("T4: after erase", () => {
  it("erase again, restore and delete all answer 410", async () => {
    const { restoreSchedule, deleteSchedule } = await import("@/lib/directory/delete");
    const { ScheduleErasedError, SCHEDULE_ALREADY_ERASED, SCHEDULE_ERASED } = await import("@/lib/directory/deleted-errors");
    await expect(erase("A", "Alpha")).rejects.toMatchObject({ status: 410, message: SCHEDULE_ALREADY_ERASED });
    await expect(restoreSchedule(await actor(), { scheduleId: ids.A })).rejects.toBeInstanceOf(ScheduleErasedError);
    await expect(restoreSchedule(await actor(), { scheduleId: ids.A })).rejects.toMatchObject({ status: 410, message: SCHEDULE_ERASED });
    await expect(deleteSchedule(await actor(), { scheduleId: ids.A, confirmName: "Alpha" })).rejects.toMatchObject({ status: 410, message: SCHEDULE_ERASED });
    expect((await row(ids.A)).status).toBe("erased");
    // A raw write can't bring it back, delete it, or clear erasedAt.
    await expect(q(`UPDATE yosched_dir.schedules SET status = 'ready' WHERE id = $1`, [ids.A])).rejects.toMatchObject({ code: "P0720" });
    await expect(q(`UPDATE yosched_dir.schedules SET "erasedAt" = NULL WHERE id = $1`, [ids.A])).rejects.toMatchObject({ code: "P0720" });
    await expect(q(`UPDATE yosched_dir.schedules SET "companyId" = $2 WHERE id = $1`, [ids.A, co.south])).rejects.toMatchObject({ code: "P0720" });
    await expect(q(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [ids.A])).rejects.toMatchObject({ code: "P0720" });
  }, 60_000);
});

describe("T5: its addresses stay reserved", () => {
  it("no new schedule, rename or company takes them", async () => {
    const { provisionSchedule, SlugTakenError } = await import("@/lib/directory/provision");
    const { renameSchedule } = await import("@/lib/directory/rename");
    for (const slug of ["alpha", "a"]) {
      await expect(provisionSchedule({ companyId: co.north, name: "New", slug, creator: { loginId: "ladmin", name: "Server Admin" } })).rejects.toBeInstanceOf(SlugTakenError);
      await expect(renameSchedule(await actor(), { scheduleId: ids.B, name: "Bravo", slug })).rejects.toBeInstanceOf(SlugTakenError);
    }
    expect((await row(ids.B)).status).toBe("ready");
  }, 60_000);
});

describe("T6: an old tab", () => {
  it("the resolver at its live and retired address and by id: erased (410), never another schedule", async () => {
    const ctx = await import("@/lib/schedule-context");
    const { SCHEDULE_ERASED } = await import("@/lib/directory/deleted-errors");
    const { deletedAddress, currentAddress } = await import("@/lib/directory/addresses");
    const { scheduleGoneNow, forgetScheduleList } = await import("@/lib/directory/schedules");
    forgetScheduleList();
    expect(await deletedAddress("north", "alpha")).toBe("erased");
    expect(await deletedAddress("north", "a")).toBe("erased");
    expect(await currentAddress("north", "a")).toBeNull();
    expect(await scheduleGoneNow(ids.A)).toBe("erased");
    await expect(ctx.runInScheduleId(ids.A, async () => 1)).rejects.toBeInstanceOf(ctx.ScheduleErasedError);
    try {
      for (const where of ["north/alpha", "north/a"]) {
        st.hdr = { "x-yosched-schedule": where };
        await expect(ctx.resolveSchedule()).rejects.toMatchObject({ status: 410, message: SCHEDULE_ERASED });
      }
    } finally { st.hdr = {}; }
  }, 60_000);

  it("a request that waited on the gate during the erase answers 410 (erased) and never runs", async () => {
    const { gated } = await import("@/lib/write-gate");
    const { runInSchedule } = await import("@/lib/schedule-context");
    await del("Y", "Yankee"); // made deleted for T10 too
    await del("Z", "Zulu");
    const paused = later(), go = later();
    const run = erase("Z", "Zulu", { beforeWrite: async () => { paused.open(); await go.p; } });
    await paused.p; // the erase holds Z's gate
    let ran = false;
    const handler = gated(async () => { ran = true; return new Response("ok"); });
    const req = runInSchedule({ id: ids.Z, schemaName: `s_${ids.Z}` }, () => handler());
    await sleep(50);
    expect(ran).toBe(false);
    go.open();
    await run;
    const res = await req;
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "This schedule was erased for good. It can't be restored." });
    expect(ran).toBe(false);
  }, 60_000);
});

describe("T7: an active company with an erased schedule", () => {
  it("its export skips the tombstone; its delete and restore leave the tombstone as it is", async () => {
    const { buildCompanyPackage } = await import("@/lib/directory/company-package");
    const { deleteCompany, restoreCompany } = await import("@/lib/directory/delete");
    const seen: string[] = [];
    const stop = new Error("stop here");
    await expect(buildCompanyPackage({ companyId: co.north, actorLoginId: "ladmin" }, {
      snapshot: async (id: string) => { seen.push(id); return { tables: {} } as never; },
      afterSnapshots: async () => { throw stop; },
    })).rejects.toBe(stop);
    expect(seen).not.toContain(ids.A);
    expect(seen).toContain(ids.B);
    const before = await row(ids.A);
    await deleteCompany(await actor(), { companyId: co.north, confirmName: "North" });
    expect(await row(ids.A)).toEqual(before);
    await restoreCompany(await actor(), { companyId: co.north });
    expect(await row(ids.A)).toEqual(before);
    expect((await row(ids.B)).deletedAt).toBeNull();
  }, 60_000);
});

describe("T9: what the panel shows", () => {
  it("a schedule: the people who could open only it (a role, and a login with another schedule, are not listed)", async () => {
    const { erasePreview } = await import("@/lib/directory/erase");
    await del("D", "Delta");
    const p = await erasePreview("schedule", ids.D);
    expect(p).toEqual({ kind: "schedule", id: ids.D, name: "Delta", address: "north/d", people: [{ name: "Only Delta", email: "user-7@example.com" }], schedules: [], companyAdmins: [] });
    await expect(erasePreview("schedule", ids.A)).rejects.toMatchObject({ status: 410 });
    await expect(erasePreview("schedule", ids.B)).rejects.toMatchObject({ status: 409 });
    await expect(erasePreview("schedule", MAIN)).rejects.toMatchObject({ status: 409 });
    await expect(erasePreview("schedule", "nosuch")).rejects.toMatchObject({ status: 404 });
  }, 60_000);

  it("after the erase those people keep their login but can't sign in", async () => {
    const logins = await import("@/lib/directory/logins");
    await erase("D", "Delta");
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.logins WHERE id IN ('lonlyd', 'lrole', 'lboth')`)).rows[0].n).toBe(3);
    expect(await logins.loginMaySignIn("lonlyd")).toBe(false);
    expect(await logins.loginMaySignIn("lrole")).toBe(true);
    expect(await logins.loginMaySignIn("lboth")).toBe(true);
  }, 60_000);
});

describe("T8: erasing a company", () => {
  it("the preview lists its schedules (alone or with it) and its administrators", async () => {
    const { erasePreview } = await import("@/lib/directory/erase");
    const { deleteCompany } = await import("@/lib/directory/delete");
    await del("G1", "Gone One");
    await del("G3", "Gone Three");
    await erase("G3", "Gone Three");
    await deleteCompany(await actor(), { companyId: co.gone, confirmName: "Gone" });
    const p = await erasePreview("company", co.gone);
    expect(p).toEqual({ kind: "company", id: co.gone, name: "Gone", address: "gone",
      people: [{ name: "Only Gone", email: "user-9@example.com" }],
      schedules: [{ name: "Gone One", alone: true }, { name: "Gone Two", alone: false }],
      companyAdmins: [{ name: "Gone Admin", email: "user-10@example.com" }] });
    await expect(erasePreview("company", co.north)).rejects.toMatchObject({ status: 409 });
    await expect(erasePreview("company", MAIN_CO)).rejects.toMatchObject({ status: 409 });
  }, 60_000);

  it("every schedule of it ends erased (with it, alone, already erased); its administrators go; then 410", async () => {
    const { eraseCompany, CONFIRM_ERASE_COMPANY } = await import("@/lib/directory/erase");
    const { COMPANY_ALREADY_ERASED } = await import("@/lib/directory/deleted-errors");
    const { restoreCompany } = await import("@/lib/directory/delete");
    const { manageOverview } = await import("@/lib/directory/manage-overview");
    const ca = await import("@/lib/directory/company-admin");
    await expect(eraseCompany(await actor(), { companyId: co.gone, confirmName: "gone" })).rejects.toMatchObject({ status: 400, message: CONFIRM_ERASE_COMPANY });
    await eraseCompany(await actor(), { companyId: co.gone, confirmName: "Gone" });
    for (const k of ["G1", "G2", "G3"]) {
      expect((await row(ids[k])).status).toBe("erased");
      expect(await schemaThere(ids[k])).toBe(false);
    }
    const c = await coRow(co.gone);
    expect(c.status).toBe("erased");
    expect(c.deletedAt).toBeInstanceOf(Date);
    expect(c.erasedAt).toBeInstanceOf(Date);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.company_admins WHERE "companyId" = $1`, [co.gone])).rows[0].n).toBe(0);
    expect(await ca.isAnyCompanyAdmin("lgadm")).toBe(false);
    expect((await manageOverview("ladmin", { serverAdmin: true })).deleted.map((d) => d.id)).not.toContain(co.gone);
    await expect(eraseCompany(await actor(), { companyId: co.gone, confirmName: "Gone" })).rejects.toMatchObject({ status: 410, message: COMPANY_ALREADY_ERASED });
    await expect(restoreCompany(await actor(), { companyId: co.gone })).rejects.toMatchObject({ status: 410 });
    await expect(ca.createCompany(await actor(), { name: "Gone again", slug: "gone" })).rejects.toBeInstanceOf(ca.CompanySlugTakenError);
    await expect(q(`DELETE FROM yosched_dir.companies WHERE id = $1`, [co.gone])).rejects.toMatchObject({ code: "P0720" });
    await expect(q(`INSERT INTO yosched_dir.schedules (id, "companyId", slug, name, "schemaName", status, "updatedAt") VALUES ('snew0000000000000000000n', $1, 'new', 'New', 's_snew0000000000000000000n', 'provisioning', now())`, [co.gone]))
      .rejects.toMatchObject({ code: "P0720" });
  }, 120_000);

  it("a run that stops after one of two schedules: a valid state, still on the Deleted list; erasing again finishes it", async () => {
    const { eraseCompany, erasedPartly } = await import("@/lib/directory/erase");
    const { deleteCompany } = await import("@/lib/directory/delete");
    const { manageOverview } = await import("@/lib/directory/manage-overview");
    const svc = await import("@/lib/backup/service");
    const { validateDirectoryPayload } = await import("@/lib/backup/directory");
    await deleteCompany(await actor(), { companyId: co.part, confirmName: "Part" });
    const first = [ids.P1, ids.P2].sort()[0];
    const second = [ids.P1, ids.P2].sort()[1];
    const boom = new Error("injected after the first schedule");
    await expect(eraseCompany(await actor(), { companyId: co.part, confirmName: "Part" }, { afterSchedule: async () => { throw boom; } }))
      .rejects.toMatchObject({ status: 503, message: erasedPartly(1, 2) });
    expect((await row(first)).status).toBe("erased");
    expect(await schemaThere(first)).toBe(false);
    expect((await row(second)).status).toBe("ready");
    expect(await schemaThere(second)).toBe(true);
    expect((await coRow(co.part)).status).toBe("active");
    const item = (await manageOverview("ladmin", { serverAdmin: true })).deleted.find((d) => d.id === co.part);
    expect(item?.schedules).toEqual([first === ids.P1 ? "Part Two" : "Part One"]);
    const p = await svc.directoryPayload();
    expect(() => validateDirectoryPayload(structuredClone(p), p.migrations)).not.toThrow();
    await eraseCompany(await actor(), { companyId: co.part, confirmName: "Part" });
    expect((await row(second)).status).toBe("erased");
    expect((await coRow(co.part)).status).toBe("erased");
  }, 120_000);
});

describe("T10: erase against what runs beside it", () => {
  it("paused under its locks: a restore of it (410), a second erase of it (410), a grant and a delete elsewhere (both done)", async () => {
    const { restoreSchedule, deleteSchedule, restoreSchedule: restore2 } = await import("@/lib/directory/delete");
    const { changeAccess } = await import("@/lib/directory/access");
    await del("E", "Echo");
    const paused = later(), go = later();
    const run = erase("E", "Echo", { beforeWrite: async () => { paused.open(); await go.p; } });
    await paused.p;
    const settled = <T,>(p: Promise<T>) => p.then((v) => ({ ok: true as const, v }), (e) => ({ ok: false as const, e }));
    const restoring = settled(restoreSchedule(await actor(), { scheduleId: ids.E }));
    const again = settled(erase("E", "Echo"));
    const staff = (await q(`SELECT id FROM "s_${ids.B}".groups WHERE name = 'Staff'`)).rows[0].id as string;
    const grant = settled(changeAccess(await actor(), { scheduleId: ids.B, action: "grant", targetLoginId: "lplain", groupId: staff }));
    const deleting = settled(deleteSchedule(await actor(), { scheduleId: ids.C, confirmName: "Charlie" }));
    await sleep(300);
    go.open();
    await run;
    const [r1, r2, r3, r4] = await Promise.all([restoring, again, grant, deleting]);
    expect(r1.ok ? "restored" : (r1.e as { status?: number }).status).toBe(410);
    expect(r2.ok ? "erased twice" : (r2.e as { status?: number }).status).toBe(410);
    expect(r3.ok, r3.ok ? "" : String((r3 as { e: unknown }).e)).toBe(true);
    expect(r4.ok, r4.ok ? "" : String((r4 as { e: unknown }).e)).toBe(true);
    expect((await row(ids.E)).status).toBe("erased");
    expect((await row(ids.C)).deletedAt).toBeInstanceOf(Date);
    expect((await q(`SELECT "isActive" FROM "s_${ids.B}".users WHERE "loginId" = 'lplain'`)).rows).toEqual([{ isActive: true }]);
    await restore2(await actor(), { scheduleId: ids.C });
  }, 120_000);

  it("the other order: restored first, then the erase is refused (409, not deleted)", async () => {
    const { restoreSchedule } = await import("@/lib/directory/delete");
    const { SCHEDULE_NOT_DELETED_FOR_ERASE } = await import("@/lib/directory/erase");
    await del("B", "Bravo");
    await restoreSchedule(await actor(), { scheduleId: ids.B });
    await expect(erase("B", "Bravo")).rejects.toMatchObject({ status: 409, message: SCHEDULE_NOT_DELETED_FOR_ERASE });
    expect(await schemaThere(ids.B)).toBe(true);
  }, 60_000);

  // Y (deleted, never erased) holds the backup at its users table; X is erased meanwhile.
  async function holdAt(schedule: string) {
    const holder = pg.newClient();
    await holder.connect();
    await holder.query("BEGIN");
    await holder.query(`LOCK TABLE "s_${schedule}"."users" IN ACCESS EXCLUSIVE MODE`);
    return holder;
  }
  async function waitBlocked(pattern: string) {
    for (let i = 0; i < 500; i++) {
      const { rows } = await q(`SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND query LIKE $1`, [pattern]);
      if (rows.length) return;
      await sleep(10);
    }
    throw new Error("never blocked");
  }

  it("the logins backup that listed a schedule before its erase: read again once, the file omits it and validates", async () => {
    const svc = await import("@/lib/backup/service");
    const { validateDirectoryPayload } = await import("@/lib/backup/directory");
    expect(ids.Y < ids.X || ids.Y > ids.X).toBe(true);
    const [low, high] = [ids.X, ids.Y].sort(); // the backup reads the users tables in id order
    const [lowKey, highKey] = low === ids.X ? ["X", "Y"] : ["Y", "X"];
    // The lower one holds the read; the higher one is erased meanwhile.
    if ((await row(ids[lowKey])).deletedAt === null) await del(lowKey, lowKey === "X" ? "Xray" : "Yankee");
    if ((await row(ids[highKey])).deletedAt === null) await del(highKey, highKey === "X" ? "Xray" : "Yankee");
    await addUser(high, "lx", "Staff");
    const holder = await holdAt(low);
    const backup = svc.directoryPayload().then((p) => ({ p }), (e) => ({ e }));
    await waitBlocked(`%s_${low}%users%`);
    await erase(highKey, highKey === "X" ? "Xray" : "Yankee");
    await holder.query("COMMIT");
    await holder.end();
    const got = await backup;
    expect("e" in got ? String((got as { e: unknown }).e) : "ok").toBe("ok");
    const p = (got as { p: Awaited<ReturnType<typeof svc.directoryPayload>> }).p;
    expect(p.schedules).not.toContain(high);
    expect(p.links!.some((l) => l.scheduleId === high)).toBe(false);
    expect(p.directory!.erased!.schedules.map((s) => s.id)).toContain(high);
    expect(() => validateDirectoryPayload(structuredClone(p), p.migrations)).not.toThrow();
    ids.LOW = low;
  }, 120_000);

  it("loginReach while a schedule it lists is erased: read again once, the answer leaves it out", async () => {
    const { loginReach } = await import("@/lib/directory/logins");
    await addUser(ids.B, "lx", "Staff");
    expect(await loginReach("lx")).toEqual([ids.B]); // the erased one is gone already
    // A deleted schedule with a row of lx, erased while the read waits on another deleted schedule's table.
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const W = (await provisionSchedule({ companyId: co.north, name: "Whiskey", slug: "w", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
    ids.W = W;
    await addUser(W, "lx", "Staff");
    await del("W", "Whiskey");
    const holder = await holdAt(ids.LOW);
    const reach = loginReach("lx").then((v) => ({ v }), (e) => ({ e }));
    await waitBlocked(`%s_${ids.LOW}%users%`);
    const erasing = erase("W", "Whiskey");
    await sleep(300);
    await holder.query("COMMIT");
    await holder.end();
    await erasing;
    const got = await reach;
    expect("e" in got ? String((got as { e: unknown }).e) : "ok").toBe("ok");
    expect((got as { v: string[] }).v.sort()).toEqual([ids.B]);
  }, 120_000);
});

describe("T11: the worst case for recovery", () => {
  it("every other schedule erased, the only usable administrator in the first schedule: first-run stays closed, the next backup validates", async () => {
    const svc = await import("@/lib/backup/service");
    const { validateDirectoryPayload } = await import("@/lib/backup/directory");
    const { loginMaySignIn } = await import("@/lib/directory/logins");
    const left = (await q(`SELECT s.id, s.name, s."deletedAt", c."deletedAt" AS cd FROM yosched_dir.schedules s JOIN yosched_dir.companies c ON c.id = s."companyId"
      WHERE s.status = 'ready' AND s."schemaName" <> 'public' ORDER BY s.id`)).rows as { id: string; name: string; deletedAt: Date | null; cd: Date | null }[];
    const { deleteSchedule, restoreCompany } = await import("@/lib/directory/delete");
    const { eraseSchedule } = await import("@/lib/directory/erase");
    for (const c of Object.values(co)) if ((await coRow(c)).deletedAt && (await coRow(c)).status === "active") await restoreCompany(await actor(), { companyId: c });
    for (const s of left) {
      if (!(await row(s.id)).deletedAt) await deleteSchedule(await actor(), { scheduleId: s.id, confirmName: s.name });
      await eraseSchedule(await actor(), { scheduleId: s.id, confirmName: s.name });
    }
    expect((await q(`SELECT id FROM yosched_dir.schedules WHERE status = 'ready'`)).rows).toEqual([{ id: MAIN }]);
    expect(await loginMaySignIn("ladmin")).toBe(true);
    expect(await svc.inFirstRun(async () => "open")).toBeNull(); // the first schedule isn't empty
    const p = await svc.directoryPayload();
    expect(p.format).toBe(10); // card #796 (card #613 slice 2: 10 adds the other servers): 9 adds the company backup part; card #753: 8 adds the server part
    expect(() => validateDirectoryPayload(structuredClone(p), p.migrations)).not.toThrow();
    await expect(q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'ladmin'`)).rejects.toMatchObject({ code: "P0612" });
  }, 300_000);
});
