import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #719 slice 2a: deleting a schedule or a company hides it (kept whole), a server administrator
// restores it. On a REAL Postgres (a private embedded server; never the live database), with the real
// migrations and triggers and the app's real Prisma clients.
//   main/main   the first schedule (can never be deleted, nor its company)
//   north/a     Alpha  (deleted and restored below; renamed first, so it has a retired address)
//   north/b     Bravo
//   south/c     Charlie (lsa2's only access: the last usable server administrator test)

const st = vi.hoisted(() => ({ hdr: {} as Record<string, string> }));
// resolveSchedule reads the request's schedule header; outside these tests' own values it finds none,
// exactly as outside a request.
vi.mock("next/headers", () => ({ headers: async () => new Headers(st.hdr) }));

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);
const MAIN = "smain0000000000000000000";
const MAIN_CO = "cmain0000000000000000000";
let NORTH = "", SOUTH = "", A = "", B = "", C = "";
let withoutTotpBefore = 0;

async function actor(id = "ladmin") {
  const { getDirEpoch } = await import("@/lib/directory/logins");
  const sv = (await q(`SELECT "sessionVersion" FROM yosched_dir.logins WHERE id = $1`, [id])).rows[0].sessionVersion as number;
  return { loginId: id, sv, ep: await getDirEpoch() };
}
const row = async (id: string) => (await q(`SELECT "deletedAt", "deletedWithCompany" FROM yosched_dir.schedules WHERE id = $1`, [id])).rows[0];
const coRow = async (id: string) => (await q(`SELECT "deletedAt" FROM yosched_dir.companies WHERE id = $1`, [id])).rows[0];
async function addUser(scheduleId: string, loginId: string, group: string) {
  const s = `s_${scheduleId}`;
  await q(`INSERT INTO "${s}".users (id, name, "groupId", "loginId", "isActive", "updatedAt")
    SELECT $1, $2, g.id, $2, true, now() FROM "${s}".groups g WHERE g.name = $3`, [`u_${loginId}_${scheduleId}`.slice(0, 40), loginId, group]);
}

beforeAll(async () => {
  pg = await startTestPg(["public"], ["public"], async (admin, schema) => {
    if (schema !== "public") return;
    await admin.query(`INSERT INTO groups (id, name, permissions, level, "updatedAt") VALUES
      ('gadmin', 'Administrators', ARRAY['users:view','users:edit'], 3, now()), ('gstaff', 'Staff', ARRAY['schedule:view'], 1, now())`);
    await admin.query(`INSERT INTO users (id, name, "groupId", "isActive", "loginId", "updatedAt") VALUES
      ('ufirst', 'First', 'gadmin', true, 'ladmin', now()), ('uboth', 'Both', 'gstaff', true, 'lboth', now())`);
  });
  await q(`SET search_path = public`);
  await q(`INSERT INTO yosched_dir.logins (id, email, name, "isServerAdmin", "updatedAt") VALUES
    ('ladmin', 'user-1@example.com', 'Server Admin', true, now()),
    ('lsa2', 'user-2@example.com', 'Second Admin', true, now()),
    ('lco', 'user-3@example.com', 'Company Admin', false, now()),
    ('lplain', 'user-4@example.com', 'Plain', false, now()),
    ('lonly', 'user-5@example.com', 'Only Alpha', false, now()),
    ('lboth', 'user-6@example.com', 'Both', false, now()),
    ('lab', 'user-7@example.com', 'Alpha Bravo', false, now())`);
  const { setScheduleLoaderForTests } = await import("@/lib/directory/schedules");
  setScheduleLoaderForTests(null); // the real directory
  const { createCompany, addCompanyAdmin } = await import("@/lib/directory/company-admin");
  const { provisionSchedule } = await import("@/lib/directory/provision");
  NORTH = (await createCompany(await actor(), { name: "North", slug: "north" })).id;
  SOUTH = (await createCompany(await actor(), { name: "South", slug: "south" })).id;
  await addCompanyAdmin(await actor(), NORTH, "user-3@example.com");
  A = (await provisionSchedule({ companyId: NORTH, name: "Alpha", slug: "a", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  B = (await provisionSchedule({ companyId: NORTH, name: "Bravo", slug: "b", creator: { loginId: "ladmin", name: "Server Admin" } })).id;
  C = (await provisionSchedule({ companyId: SOUTH, name: "Charlie", slug: "c", creator: { loginId: "lsa2", name: "Second Admin" } })).id;
  await addUser(A, "lonly", "Staff");
  await addUser(A, "lco", "Staff");
  await addUser(A, "lab", "Staff");
  await addUser(B, "lab", "Staff");
}, 240_000);
afterAll(async () => {
  const { closeDirPrisma } = await import("@/lib/directory/client");
  const { disconnectAll } = await import("@/lib/prisma");
  await disconnectAll().catch(() => {});
  await closeDirPrisma();
  await pg?.stop();
}, 60_000);

describe("card #719: the first schedule and its company can never be deleted", () => {
  it("the database refuses it from any writer (a raw statement included); clearing is fine", async () => {
    await expect(q(`UPDATE yosched_dir.schedules SET "deletedAt" = now() WHERE "schemaName" = 'public'`)).rejects.toMatchObject({ code: "P0719" });
    await expect(q(`UPDATE yosched_dir.schedules SET "deletedWithCompany" = true WHERE "schemaName" = 'public'`)).rejects.toMatchObject({ code: "P0719" });
    await expect(q(`UPDATE yosched_dir.companies SET "deletedAt" = now() WHERE id = $1`, [MAIN_CO])).rejects.toMatchObject({ code: "P0719" });
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = NULL WHERE "schemaName" = 'public'`);
    expect(await row(MAIN)).toEqual({ deletedAt: null, deletedWithCompany: false });
    expect(await coRow(MAIN_CO)).toEqual({ deletedAt: null });
  }, 60_000);

  it("the app refuses it with the sentence the page shows (409)", async () => {
    const { deleteSchedule, deleteCompany, FIRST_SCHEDULE_UNDELETABLE } = await import("@/lib/directory/delete");
    await expect(deleteSchedule(await actor(), { scheduleId: MAIN, confirmName: "Main" })).rejects.toMatchObject({ status: 409, message: FIRST_SCHEDULE_UNDELETABLE });
    await expect(deleteCompany(await actor(), { companyId: MAIN_CO, confirmName: "Main" })).rejects.toMatchObject({ status: 409 });
    expect(await row(MAIN)).toEqual({ deletedAt: null, deletedWithCompany: false });
  }, 60_000);
});

describe("card #719: deleting a schedule", () => {
  it("who may: a plain login and a stale session are refused; a wrong typed name is refused; nothing changes", async () => {
    const { deleteSchedule, CONFIRM_SCHEDULE } = await import("@/lib/directory/delete");
    const { NotCompanyAdminError } = await import("@/lib/directory/company-admin");
    const { SessionEndedError } = await import("@/lib/directory/dir-write");
    const { renameSchedule } = await import("@/lib/directory/rename");
    const { countActiveLoginsWithoutTotp } = await import("@/lib/directory/logins");
    // A retired address for Alpha: "a" stays reserved for it, "alpha" is live.
    await renameSchedule(await actor(), { scheduleId: A, name: "Alpha", slug: "alpha" });
    withoutTotpBefore = await countActiveLoginsWithoutTotp();
    await expect(deleteSchedule(await actor("lplain"), { scheduleId: A, confirmName: "Alpha" })).rejects.toBeInstanceOf(NotCompanyAdminError);
    await expect(deleteSchedule({ ...(await actor("lco")), sv: -1 }, { scheduleId: A, confirmName: "Alpha" })).rejects.toBeInstanceOf(SessionEndedError);
    await expect(deleteSchedule(await actor("lco"), { scheduleId: A, confirmName: "alpha" })).rejects.toMatchObject({ status: 400, message: CONFIRM_SCHEDULE });
    await expect(deleteSchedule(await actor("lco"), { scheduleId: A, confirmName: undefined })).rejects.toMatchObject({ status: 400 });
    expect(await row(A)).toEqual({ deletedAt: null, deletedWithCompany: false });
  }, 60_000);

  it("an administrator of its company deletes it; a second delete answers 410", async () => {
    const { deleteSchedule } = await import("@/lib/directory/delete");
    const { ScheduleDeletedError } = await import("@/lib/schedule-context");
    await deleteSchedule(await actor("lco"), { scheduleId: A, confirmName: " Alpha " });
    const r = await row(A);
    expect(r.deletedAt).toBeInstanceOf(Date);
    expect(r.deletedWithCompany).toBe(false);
    await expect(deleteSchedule(await actor(), { scheduleId: A, confirmName: "Alpha" })).rejects.toBeInstanceOf(ScheduleDeletedError);
    await expect(deleteSchedule(await actor(), { scheduleId: A, confirmName: "Alpha" })).rejects.toMatchObject({ status: 410 });
  }, 60_000);

  it("every reader hides it: sign-in, the schedule list, the manage page, addresses, the resolver", async () => {
    const logins = await import("@/lib/directory/logins");
    const { listSchedules, findScheduleBySlugs } = await import("@/lib/directory/schedules");
    const { manageOverview } = await import("@/lib/directory/manage-overview");
    const { currentAddress, forwardTarget, deletedAddress } = await import("@/lib/directory/addresses");
    const ctx = await import("@/lib/schedule-context");
    expect((await listSchedules({ fresh: true })).find((s) => s.id === A)?.deleted).toBe(true);
    expect((await listSchedules({ fresh: true })).find((s) => s.id === B)?.deleted).toBe(false);
    expect(await logins.schedulesForLogin("lonly")).toEqual([]);
    expect((await logins.schedulesForLogin("lab")).map((s) => s.id)).toEqual([B]);
    expect((await logins.schedulesForLogin("lboth")).map((s) => s.id)).toEqual([MAIN]);
    // A login whose only schedule is deleted can't sign in; one with another schedule still can.
    expect(await logins.loginMaySignIn("lonly")).toBe(false);
    expect(await logins.loginMaySignIn("lboth")).toBe(true);
    expect(await logins.loginMaySignIn("lco")).toBe(true); // still an administrator of North
    expect(await logins.countActiveLoginsWithoutTotp()).toBe(withoutTotpBefore - 1);

    const sa = await manageOverview("ladmin", { serverAdmin: true });
    expect(sa.schedules.map((s) => s.id)).not.toContain(A);
    expect(sa.schedules.map((s) => s.id)).toEqual(expect.arrayContaining([B, C, MAIN]));
    expect(sa.deleted).toEqual([{ kind: "schedule", id: A, companyId: NORTH, companyName: "North", name: "Alpha", slug: "alpha",
      deletedAt: (await row(A)).deletedAt.toISOString(), withCompany: false, schedules: [], backupSchedules: [] }]);
    expect(sa.firstScheduleId).toBe(MAIN);
    expect(sa.firstCompanyId).toBe(MAIN_CO);
    const co = await manageOverview("lco");
    expect(co.schedules.map((s) => s.id)).toEqual([B]);
    expect(co.deleted).toEqual([]); // server administrators only

    expect(await currentAddress("north", "alpha")).toBeNull();
    expect(await forwardTarget("north", "a", "/staff")).toBeNull();
    expect(await deletedAddress("north", "alpha")).toBe("deleted"); // its live address (card #719 2b: or "erased")
    expect(await deletedAddress("north", "a")).toBe("deleted"); // its retired one
    expect(await deletedAddress("north", "b")).toBeNull();
    expect(await deletedAddress("nowhere", "x")).toBeNull();

    expect((await findScheduleBySlugs("north", "alpha"))?.deleted).toBe(true);
    await expect(ctx.runInScheduleId(A, async () => 1)).rejects.toBeInstanceOf(ctx.ScheduleDeletedError);
    st.hdr = { "x-yosched-schedule": "north/alpha" };
    try {
      await expect(ctx.resolveSchedule()).rejects.toBeInstanceOf(ctx.ScheduleDeletedError);
      st.hdr = { "x-yosched-schedule": "north/a" };
      await expect(ctx.resolveSchedule()).rejects.toBeInstanceOf(ctx.ScheduleDeletedError);
      st.hdr = { "x-yosched-schedule": "north/zzz" };
      await expect(ctx.resolveSchedule()).rejects.toBeInstanceOf(ctx.NoScheduleError);
      st.hdr = { "x-yosched-schedule": "north/b" };
      expect(await ctx.resolveSchedule()).toEqual({ id: B, schemaName: `s_${B}` });
    } finally { st.hdr = {}; }
  }, 60_000);

  it("access, copy and export refuse a deleted schedule", async () => {
    const { changeAccess } = await import("@/lib/directory/access");
    const { buildPackage } = await import("@/lib/directory/schedule-package");
    await expect(changeAccess(await actor(), { scheduleId: A, action: "revoke", targetLoginId: "lonly" })).rejects.toMatchObject({ status: 410 });
    await expect(buildPackage({ scheduleId: A, actorLoginId: "ladmin" })).rejects.toThrow();
    expect((await q(`SELECT "isActive" FROM "s_${A}".users WHERE "loginId" = 'lonly'`)).rows).toEqual([{ isActive: true }]);
  }, 60_000);

  it("strandedLogins: the people left with no schedule if these are deleted", async () => {
    const { strandedLogins } = await import("@/lib/directory/delete");
    // lab's other schedule (Alpha) is deleted already, so Bravo is its last.
    expect(await strandedLogins([B])).toEqual([{ loginId: "lab", name: "Alpha Bravo", email: "user-7@example.com" }]);
    expect(await strandedLogins([C])).toEqual([{ loginId: "lsa2", name: "Second Admin", email: "user-2@example.com" }]);
    expect(await strandedLogins([])).toEqual([]);
    expect((await strandedLogins([MAIN])).map((l) => l.loginId)).toEqual(["lboth"]);
  }, 60_000);

  it("restore: server administrators only; the schedule comes back as it was", async () => {
    const { restoreSchedule } = await import("@/lib/directory/delete");
    const { NotServerAdminError } = await import("@/lib/directory/dir-write");
    const logins = await import("@/lib/directory/logins");
    await expect(restoreSchedule(await actor("lco"), { scheduleId: A })).rejects.toBeInstanceOf(NotServerAdminError);
    await restoreSchedule(await actor(), { scheduleId: A });
    expect(await row(A)).toEqual({ deletedAt: null, deletedWithCompany: false });
    expect(await logins.loginMaySignIn("lonly")).toBe(true);
    expect((await logins.schedulesForLogin("lonly")).map((s) => s.id)).toEqual([A]);
    await expect(restoreSchedule(await actor(), { scheduleId: A })).rejects.toMatchObject({ status: 409 });
  }, 60_000);
});

describe("card #719: a request that waited on the gate while its schedule was deleted", () => {
  it("answers 410 and never runs", async () => {
    const { gateFor, gated } = await import("@/lib/write-gate");
    const { runInSchedule } = await import("@/lib/schedule-context");
    const { forgetScheduleList } = await import("@/lib/directory/schedules");
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((r) => { held = r; });
    const hold = gateFor(B).exclusive(() => { held(); return new Promise<void>((r) => { release = r; }); });
    await holding;
    let ran = false;
    const handler = gated(async () => { ran = true; return new Response("ok"); });
    const req = runInSchedule({ id: B, schemaName: `s_${B}` }, () => handler());
    await new Promise((r) => setTimeout(r, 50));
    expect(ran).toBe(false);
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = now() WHERE id = $1`, [B]);
    release();
    await hold;
    const res = await req;
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "This schedule was deleted." });
    expect(ran).toBe(false);
    await q(`UPDATE yosched_dir.schedules SET "deletedAt" = NULL WHERE id = $1`, [B]);
    forgetScheduleList();
    const ok = await runInSchedule({ id: B, schemaName: `s_${B}` }, () => handler());
    expect(ok.status).toBe(200);
  }, 60_000);
});

describe("card #719: deleting and restoring a company", () => {
  it("server administrators only; the typed name; already deleted; then its not-yet-deleted schedules go with it", async () => {
    const { deleteCompany, deleteSchedule, CONFIRM_COMPANY } = await import("@/lib/directory/delete");
    const { NotServerAdminError } = await import("@/lib/directory/dir-write");
    const { CompanyDeletedError } = await import("@/lib/directory/company-admin");
    await expect(deleteCompany(await actor("lco"), { companyId: NORTH, confirmName: "North" })).rejects.toBeInstanceOf(NotServerAdminError);
    await expect(deleteCompany(await actor(), { companyId: NORTH, confirmName: "north" })).rejects.toMatchObject({ status: 400, message: CONFIRM_COMPANY });
    // Alpha deleted on its own first: the company's restore must not bring it back.
    await deleteSchedule(await actor(), { scheduleId: A, confirmName: "Alpha" });
    await deleteCompany(await actor(), { companyId: NORTH, confirmName: "North" });
    expect((await coRow(NORTH)).deletedAt).toBeInstanceOf(Date);
    expect((await row(B)).deletedWithCompany).toBe(true);
    expect((await row(B)).deletedAt).toBeInstanceOf(Date);
    expect((await row(A)).deletedWithCompany).toBe(false);
    await expect(deleteCompany(await actor(), { companyId: NORTH, confirmName: "North" })).rejects.toBeInstanceOf(CompanyDeletedError);
    await expect(deleteCompany(await actor(), { companyId: NORTH, confirmName: "North" })).rejects.toMatchObject({ status: 410 });
  }, 60_000);

  it("a deleted company: nobody manages it, its administrators lose that role, it is one row on the Deleted list", async () => {
    const ca = await import("@/lib/directory/company-admin");
    const logins = await import("@/lib/directory/logins");
    const { manageOverview } = await import("@/lib/directory/manage-overview");
    expect((await ca.managedCompanies("ladmin")).map((c) => c.id)).not.toContain(NORTH);
    expect(await ca.canManageCompany("ladmin", NORTH)).toBe(false);
    expect(await ca.isAnyCompanyAdmin("lco")).toBe(false);
    expect(await logins.loginMaySignIn("lco")).toBe(false);
    expect(await logins.schedulesForLogin("lab")).toEqual([]);
    const sa = await manageOverview("ladmin", { serverAdmin: true });
    expect(sa.companies.map((c) => c.id)).not.toContain(NORTH);
    expect(sa.schedules.map((s) => s.id)).not.toContain(B);
    expect(sa.admins.map((a) => a.companyId)).not.toContain(NORTH);
    expect(sa.deleted).toEqual([{ kind: "company", id: NORTH, companyId: NORTH, companyName: "North", name: "North", slug: "north",
      deletedAt: (await coRow(NORTH)).deletedAt.toISOString(), withCompany: false, schedules: ["Bravo"],
      backupSchedules: [{ id: A, name: "Alpha" }, { id: B, name: "Bravo" }] }]); // Codex r1 WARNING; card #727: every schedule's saved backups: what comes back with it
    expect((await manageOverview("lco")).companies).toEqual([]);
  }, 60_000);

  it("no new schedule in a deleted company, no export of it, no schedule restore before the company's", async () => {
    const { provisionSchedule } = await import("@/lib/directory/provision");
    const { CompanyDeletedError } = await import("@/lib/directory/company-admin");
    const { buildCompanyPackage } = await import("@/lib/directory/company-package");
    const { restoreSchedule, RESTORE_COMPANY_FIRST } = await import("@/lib/directory/delete");
    await expect(provisionSchedule({ companyId: NORTH, name: "Delta", slug: "d", creator: { loginId: "ladmin", name: "Server Admin" } }))
      .rejects.toBeInstanceOf(CompanyDeletedError);
    expect((await q(`SELECT count(*)::int n FROM yosched_dir.schedules WHERE "companyId" = $1`, [NORTH])).rows[0].n).toBe(2);
    await expect(buildCompanyPackage({ companyId: NORTH, actorLoginId: "ladmin" })).rejects.toMatchObject({ status: 410 });
    await expect(restoreSchedule(await actor(), { scheduleId: B })).rejects.toMatchObject({ status: 409, message: RESTORE_COMPANY_FIRST });
  }, 60_000);

  it("its restore brings back the company and the schedules deleted with it, not one deleted on its own before", async () => {
    const { restoreCompany, restoreSchedule } = await import("@/lib/directory/delete");
    const { NotServerAdminError } = await import("@/lib/directory/dir-write");
    await expect(restoreCompany(await actor("lco"), { companyId: NORTH })).rejects.toBeInstanceOf(NotServerAdminError);
    await restoreCompany(await actor(), { companyId: NORTH });
    expect(await coRow(NORTH)).toEqual({ deletedAt: null });
    expect(await row(B)).toEqual({ deletedAt: null, deletedWithCompany: false });
    expect((await row(A)).deletedAt).toBeInstanceOf(Date);
    await expect(restoreCompany(await actor(), { companyId: NORTH })).rejects.toMatchObject({ status: 409 });
    await restoreSchedule(await actor(), { scheduleId: A });
    expect(await row(A)).toEqual({ deletedAt: null, deletedWithCompany: false });
  }, 60_000);

  it("a company's export skips its deleted schedules", async () => {
    const { deleteSchedule, restoreSchedule } = await import("@/lib/directory/delete");
    const { buildCompanyPackage } = await import("@/lib/directory/company-package");
    await deleteSchedule(await actor(), { scheduleId: A, confirmName: "Alpha" });
    const seen: string[] = [];
    const stop = new Error("stop here");
    await expect(buildCompanyPackage({ companyId: NORTH, actorLoginId: "ladmin" }, {
      snapshot: async (id: string) => { seen.push(id); return { tables: {} } as never; },
      afterSnapshots: async () => { throw stop; },
    })).rejects.toBe(stop);
    expect(seen).toEqual([B]);
    await restoreSchedule(await actor(), { scheduleId: A });
  }, 60_000);
});

describe("card #719: a server administrator who can sign in always remains", () => {
  it("deleting the schedule (or company) that holds the last usable one's access is refused; nothing changes", async () => {
    const { deleteSchedule, deleteCompany } = await import("@/lib/directory/delete");
    const { ServerAdminGuardError } = await import("@/lib/directory/logins");
    // ladmin gives up the role: lsa2 (whose only access is Charlie's Admin group) is the last usable one.
    await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'ladmin'`);
    try {
      await expect(deleteSchedule(await actor("lsa2"), { scheduleId: C, confirmName: "Charlie" })).rejects.toBeInstanceOf(ServerAdminGuardError);
      expect(await row(C)).toEqual({ deletedAt: null, deletedWithCompany: false });
      await expect(deleteCompany(await actor("lsa2"), { companyId: SOUTH, confirmName: "South" })).rejects.toBeInstanceOf(ServerAdminGuardError);
      expect(await coRow(SOUTH)).toEqual({ deletedAt: null });
      expect(await row(C)).toEqual({ deletedAt: null, deletedWithCompany: false });
    } finally {
      await q(`UPDATE yosched_dir.logins SET "isServerAdmin" = true WHERE id = 'ladmin'`);
    }
    // With ladmin usable again (in the first schedule), Charlie may go.
    await deleteSchedule(await actor("lsa2"), { scheduleId: C, confirmName: "Charlie" });
    expect((await row(C)).deletedAt).toBeInstanceOf(Date);
    // And now the database itself refuses taking ladmin's role away: lsa2's access is in a deleted schedule.
    await expect(q(`UPDATE yosched_dir.logins SET "isServerAdmin" = false WHERE id = 'ladmin'`)).rejects.toMatchObject({ code: "P0612" });
  }, 60_000);
});
