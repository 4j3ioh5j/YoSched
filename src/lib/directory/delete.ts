import type { Client } from "pg";
import { assertCompanyNotMoving, viaClient } from "./company-moves";
import { dirPrisma } from "./client";
import { assertSchemaName, SCHEMA_NAME_RE } from "./db-url";
import { CAN_MANAGE_COMPANY_SQL, NotCompanyAdminError, canManageCompany } from "./company-admin";
import { DIR_TOUCHED_TABLES, NotServerAdminError, SERVER_ADMINS_LOCK_SQL, SessionEndedError, type ActorClaims } from "./dir-write";
import { CompanyDeletedError, CompanyErasedError, ScheduleDeletedError, ScheduleErasedError } from "./deleted-errors";
import { ServerAdminGuardError, isServerAdminGuardViolation } from "./logins";
import { provisioningClient } from "./provision";
import { ScheduleNotReadyError } from "./rename";
import { forgetScheduleList } from "./schedules";
import { gateFor } from "@/lib/write-gate";

// Card #719 slice 2a: delete a schedule or a company (hidden, kept whole: its data, its rows, its
// addresses), and restore it. Status is untouched (a deleted schedule stays 'ready' underneath); every
// reader that shows or opens schedules skips deleted ones (src/lib/directory/*, the resolver, the gate).
//
// Who: a schedule, a server administrator or an administrator of its company; a company, and every
// restore, a server administrator. The first schedule (schema public) and its company can never be
// deleted (a database trigger refuses it too). The typed name is checked here, before and under the locks.
//
// The lock order (each delete and restore is ONE transaction on its own connection, no dirWrite):
//   1. the directory's schedules table, ROW EXCLUSIVE (the ready flip's and the rename's first lock; it
//      conflicts with the SHARE lock every dirWrite takes first and with a restore's EXCLUSIVE);
//   2. a company delete or restore: companies ROW EXCLUSIVE, then the company row FOR UPDATE; a schedule
//      restore: its company row FOR SHARE (a concurrent company delete waits, or committed first);
//   3. the schedule rows FOR UPDATE, in id order;
//   4. a delete: every ready schedule's tables that the server-admins check reads (DIR_TOUCHED_TABLES,
//      id order, ACCESS SHARE): a schedule restore (ACCESS EXCLUSIVE, then the same check) meets them
//      here, never after the advisory lock below;
//   5. the actor's login FOR KEY SHARE with the session (and role) recheck;
//   6. a company administrator's authority (CAN_MANAGE_COMPANY_SQL, FOR KEY SHARE OF the login);
//   7. the write; then, for a delete, the server-admins advisory lock and assert_usable_server_admin LAST.
// Around a delete, this process holds the exclusive write gate of each schedule it hides (id order), so a
// request in flight finishes first and one that waited answers 410 (src/lib/write-gate.ts rereads).

export const CONFIRM_SCHEDULE = "Type the schedule's name exactly to delete it.";
export const CONFIRM_COMPANY = "Type the company's name exactly to delete it.";
export const FIRST_SCHEDULE_UNDELETABLE = "This is the server's first schedule. It holds the server's sign-in and backup settings, so it can't be deleted.";
export const FIRST_COMPANY_UNDELETABLE = "This company holds the server's first schedule. That schedule holds the server's sign-in and backup settings, so the company can't be deleted.";
export const COMPANY_CHANGED = "The company changed while deleting it. Try again.";
export const RESTORE_COMPANY_FIRST = "Restore its company first.";
export const SCHEDULE_NOT_DELETED = "This schedule isn't deleted. Reload the page.";
export const COMPANY_NOT_DELETED = "This company isn't deleted. Reload the page.";

/** A refusal with the status the API answers and the sentence the page shows. */
export class DeleteError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "DeleteError"; }
}

/** The statements, shared with the lock-order harness (src/lib/__tests__/lock-order-612.test.ts). */
export const DELETE_SQL = {
  lockSchedules: `LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`,
  lockCompanies: `LOCK TABLE yosched_dir."companies" IN ROW EXCLUSIVE MODE`,
  companyForUpdate: `SELECT "name", "status", "deletedAt" FROM yosched_dir."companies" WHERE "id" = $1 FOR UPDATE`,
  companyForShare: `SELECT "deletedAt" FROM yosched_dir."companies" WHERE "id" = $1 FOR SHARE`,
  scheduleForUpdate: `SELECT "companyId", "status", "name", "schemaName", "deletedAt", "deletedWithCompany" FROM yosched_dir."schedules" WHERE "id" = $1 FOR UPDATE`,
  companySchedulesForUpdate: `SELECT "id", "status", "schemaName", "deletedAt", "deletedWithCompany" FROM yosched_dir."schedules" WHERE "companyId" = $1 ORDER BY "id" FOR UPDATE`,
  readySchedules: `SELECT "id", "schemaName" FROM yosched_dir."schedules" WHERE "status" = 'ready' ORDER BY "id"`,
  tablesPresent: `SELECT t FROM unnest($1::text[]) AS t WHERE to_regclass(format('%I.%I', $2::text, t)) IS NOT NULL`,
  actorLogin: `SELECT "sessionVersion", "isServerAdmin" FROM yosched_dir."logins" WHERE "id" = $1 FOR KEY SHARE`,
  epoch: `SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default'`,
  deleteSchedule: `UPDATE yosched_dir."schedules" SET "deletedAt" = now(), "deletedWithCompany" = false, "updatedAt" = now() WHERE "id" = $1`,
  deleteCompany: `UPDATE yosched_dir."companies" SET "deletedAt" = now(), "updatedAt" = now() WHERE "id" = $1`,
  // Card #719 slice 2b: an erased schedule (a tombstone) is never touched by a flag write.
  deleteCompanySchedules: `UPDATE yosched_dir."schedules" SET "deletedAt" = now(), "deletedWithCompany" = true, "updatedAt" = now() WHERE "companyId" = $1 AND "deletedAt" IS NULL AND "status" <> 'erased'`,
  restoreSchedule: `UPDATE yosched_dir."schedules" SET "deletedAt" = NULL, "deletedWithCompany" = false, "updatedAt" = now() WHERE "id" = $1`,
  restoreCompany: `UPDATE yosched_dir."companies" SET "deletedAt" = NULL, "updatedAt" = now() WHERE "id" = $1`,
  restoreCompanySchedules: `UPDATE yosched_dir."schedules" SET "deletedAt" = NULL, "deletedWithCompany" = false, "updatedAt" = now() WHERE "companyId" = $1 AND "deletedWithCompany" AND "status" <> 'erased'`,
  assert: `SELECT yosched_dir.assert_usable_server_admin()`,
} as const;

export const named = (confirm: unknown, name: string) => typeof confirm === "string" && confirm.trim() === name.trim();
const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Run fn holding the exclusive write gate of each schedule (id order: the order every holder uses). */
export function withGates<T>(ids: string[], fn: () => Promise<T>): Promise<T> {
  const sorted = [...new Set(ids)].sort(byId);
  const hold = (i: number): Promise<T> => (i === sorted.length ? fn() : gateFor(sorted[i]).exclusive(() => hold(i + 1)));
  return hold(0);
}

/** One transaction on a connection of its own (timeouts set; rolled back on any error). */
async function inTx<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const client = await provisioningClient();
  try {
    await client.query(`SET lock_timeout = '15s'; SET statement_timeout = '30s'`);
    await client.query("BEGIN");
    try {
      const out = await fn(client);
      await client.query("COMMIT");
      return out;
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    }
  } finally {
    await client.end().catch(() => {});
  }
}

/** Step 4: the tables the server-admins check reads, of every ready schedule (id order), ACCESS SHARE. */
async function lockCheckedTables(c: Client): Promise<void> {
  for (const s of (await c.query<{ id: string; schemaName: string }>(DELETE_SQL.readySchedules)).rows) {
    if (!SCHEMA_NAME_RE.test(s.schemaName) || s.schemaName === "yosched_dir") continue;
    const schema = assertSchemaName(s.schemaName);
    const present = new Set((await c.query<{ t: string }>(DELETE_SQL.tablesPresent, [[...DIR_TOUCHED_TABLES], schema])).rows.map((r) => r.t));
    for (const t of DIR_TOUCHED_TABLES) if (present.has(t)) await c.query(`LOCK TABLE "${schema}"."${t}" IN ACCESS SHARE MODE`);
  }
}

/** Step 5: the actor's session still holds (and, when asked, the actor is a server administrator). */
export async function recheckActor(c: Client, actor: ActorClaims, serverAdmin: boolean): Promise<{ isServerAdmin: boolean }> {
  const me = (await c.query<{ sessionVersion: number; isServerAdmin: boolean }>(DELETE_SQL.actorLogin, [actor.loginId])).rows[0];
  const epoch = (await c.query<{ epoch: string }>(DELETE_SQL.epoch)).rows[0]?.epoch;
  if (!me || me.sessionVersion !== actor.sv || !epoch || epoch !== actor.ep) throw new SessionEndedError();
  if (serverAdmin && !me.isServerAdmin) throw new NotServerAdminError();
  return { isServerAdmin: me.isServerAdmin };
}

/** Step 7 of a delete: a server administrator who can sign in must remain (deleted schedules don't count). */
export async function assertAdminRemains(c: Client): Promise<void> {
  await c.query(SERVER_ADMINS_LOCK_SQL);
  try {
    await c.query(DELETE_SQL.assert);
  } catch (e) {
    if (isServerAdminGuardViolation(e)) throw new ServerAdminGuardError();
    throw e;
  }
}

export async function isServerAdminNow(loginId: string): Promise<boolean> {
  return (await dirPrisma().login.findUnique({ where: { id: loginId }, select: { isServerAdmin: true } }))?.isServerAdmin === true;
}

/** Delete one schedule. Refusals: DeleteError (400 the typed name or no such schedule, 409 the first
 *  schedule), ScheduleDeletedError (410), NotCompanyAdminError (403), SessionEndedError (401),
 *  ScheduleNotReadyError (409), ServerAdminGuardError (409). */
export async function deleteSchedule(actor: ActorClaims, input: { scheduleId: string; confirmName: unknown }): Promise<void> {
  // Checked first without locks (a refusal never waits for the gate), then again under them.
  const pre = await dirPrisma().schedule.findUnique({ where: { id: input.scheduleId }, select: {
    companyId: true, name: true, schemaName: true, status: true, deletedAt: true, company: { select: { deletedAt: true } } } });
  if (!pre) throw new DeleteError("Choose a schedule.", 400);
  if (pre.status === "erased") throw new ScheduleErasedError(); // card #719 slice 2b
  if (pre.deletedAt || pre.company.deletedAt) throw new ScheduleDeletedError();
  if (!(await canManageCompany(actor.loginId, pre.companyId))) throw new NotCompanyAdminError();
  if (pre.schemaName === "public") throw new DeleteError(FIRST_SCHEDULE_UNDELETABLE, 409);
  if (!named(input.confirmName, pre.name)) throw new DeleteError(CONFIRM_SCHEDULE, 400);

  await withGates([input.scheduleId], () => inTx(async (c) => {
    await c.query(DELETE_SQL.lockSchedules);
    const row = (await c.query<{ companyId: string; status: string; name: string; schemaName: string; deletedAt: Date | null }>(
      DELETE_SQL.scheduleForUpdate, [input.scheduleId])).rows[0];
    if (!row) throw new DeleteError("Choose a schedule.", 400);
    await lockCheckedTables(c);
    await assertCompanyNotMoving(viaClient(c), row.companyId); // card #613 3a: before the login
    await recheckActor(c, actor, false);
    const may = await c.query(`${CAN_MANAGE_COMPANY_SQL} FOR KEY SHARE OF l`, [actor.loginId, row.companyId]);
    const coDeleted = (await c.query<{ d: boolean }>(`SELECT "deletedAt" IS NOT NULL AS d FROM yosched_dir."companies" WHERE "id" = $1`, [row.companyId])).rows[0]?.d;
    if (row.status === "erased") throw new ScheduleErasedError(); // card #719 slice 2b
    if (row.deletedAt || coDeleted) throw new ScheduleDeletedError();
    if (!may.rowCount) throw new NotCompanyAdminError();
    if (row.schemaName === "public") throw new DeleteError(FIRST_SCHEDULE_UNDELETABLE, 409);
    if (row.status !== "ready") throw new ScheduleNotReadyError();
    if (!named(input.confirmName, row.name)) throw new DeleteError(CONFIRM_SCHEDULE, 400);
    await c.query(DELETE_SQL.deleteSchedule, [input.scheduleId]);
    await assertAdminRemains(c);
  }));
  forgetScheduleList();
}

/** Delete a company and every schedule of it not deleted yet (they are marked deletedWithCompany, so the
 *  company's restore brings back exactly those). Server administrators only. The schedules are read before
 *  the gates and again under the locks; a schedule made ready in between means one more try, then
 *  DeleteError(COMPANY_CHANGED, 409). */
export async function deleteCompany(actor: ActorClaims, input: { companyId: string; confirmName: unknown }): Promise<void> {
  const pre = await dirPrisma().company.findUnique({ where: { id: input.companyId }, select: { name: true, status: true, deletedAt: true } });
  if (pre?.status === "erased") throw new CompanyErasedError(); // card #719 slice 2b
  if (!pre || pre.status !== "active") throw new DeleteError("Choose a company.", 400);
  if (pre.deletedAt) throw new CompanyDeletedError();
  if (!(await isServerAdminNow(actor.loginId))) throw new NotServerAdminError();
  const hasFirst = await dirPrisma().schedule.count({ where: { companyId: input.companyId, schemaName: "public" } });
  if (hasFirst) throw new DeleteError(FIRST_COMPANY_UNDELETABLE, 409);
  if (!named(input.confirmName, pre.name)) throw new DeleteError(CONFIRM_COMPANY, 400);

  const visible = async () => (await dirPrisma().schedule.findMany({
    where: { companyId: input.companyId, status: "ready", deletedAt: null }, select: { id: true }, orderBy: { id: "asc" } })).map((s) => s.id);
  for (let attempt = 0; attempt < 2; attempt++) {
    const ids = await visible();
    const done = await withGates(ids, () => inTx(async (c) => {
      await c.query(DELETE_SQL.lockSchedules);
      await c.query(DELETE_SQL.lockCompanies);
      const co = (await c.query<{ name: string; status: string; deletedAt: Date | null }>(DELETE_SQL.companyForUpdate, [input.companyId])).rows[0];
      if (co?.status === "erased") throw new CompanyErasedError(); // card #719 slice 2b
      if (!co || co.status !== "active") throw new DeleteError("Choose a company.", 400);
      const rows = (await c.query<{ id: string; status: string; schemaName: string; deletedAt: Date | null }>(
        DELETE_SQL.companySchedulesForUpdate, [input.companyId])).rows;
      await lockCheckedTables(c);
      await assertCompanyNotMoving(viaClient(c), input.companyId); // card #613 3a
      await recheckActor(c, actor, true);
      if (co.deletedAt) throw new CompanyDeletedError();
      if (rows.some((r) => r.schemaName === "public")) throw new DeleteError(FIRST_COMPANY_UNDELETABLE, 409);
      if (!named(input.confirmName, co.name)) throw new DeleteError(CONFIRM_COMPANY, 400);
      const now = rows.filter((r) => r.status === "ready" && !r.deletedAt).map((r) => r.id);
      if (now.join() !== ids.join()) return false; // a schedule became ready (or was deleted) since the read: try again
      await c.query(DELETE_SQL.deleteCompany, [input.companyId]);
      await c.query(DELETE_SQL.deleteCompanySchedules, [input.companyId]);
      await assertAdminRemains(c);
      return true;
    }));
    if (done) { forgetScheduleList(); return; }
  }
  throw new DeleteError(COMPANY_CHANGED, 409);
}

/** Restore a deleted schedule (server administrators). Refused while its company is deleted, and (card
 *  #719 slice 2b) for good once it was erased (ScheduleErasedError, 410). */
export async function restoreSchedule(actor: ActorClaims, input: { scheduleId: string }): Promise<void> {
  const pre = await dirPrisma().schedule.findUnique({ where: { id: input.scheduleId }, select: { companyId: true } });
  if (!pre) throw new DeleteError("Choose a schedule.", 400);
  await inTx(async (c) => {
    await c.query(DELETE_SQL.lockSchedules);
    const co = (await c.query<{ deletedAt: Date | null }>(DELETE_SQL.companyForShare, [pre.companyId])).rows[0];
    const row = (await c.query<{ companyId: string; status: string; deletedAt: Date | null }>(DELETE_SQL.scheduleForUpdate, [input.scheduleId])).rows[0];
    await assertCompanyNotMoving(viaClient(c), pre.companyId); // card #613 3a
    await recheckActor(c, actor, true);
    if (!row || !co || row.companyId !== pre.companyId) throw new DeleteError("Choose a schedule.", 400);
    if (row.status === "erased") throw new ScheduleErasedError(); // card #719 slice 2b: before deletedAt (an older build may clear it)
    if (co.deletedAt) throw new DeleteError(RESTORE_COMPANY_FIRST, 409);
    if (!row.deletedAt) throw new DeleteError(SCHEDULE_NOT_DELETED, 409);
    await c.query(DELETE_SQL.restoreSchedule, [input.scheduleId]);
  });
  forgetScheduleList();
}

/** Restore a deleted company and the schedules deleted with it (not ones deleted on their own before; card
 *  #719 slice 2b: nor ones erased, after a company erase that stopped part way). An erased company: 410. */
export async function restoreCompany(actor: ActorClaims, input: { companyId: string }): Promise<void> {
  await inTx(async (c) => {
    await c.query(DELETE_SQL.lockSchedules);
    await c.query(DELETE_SQL.lockCompanies);
    const co = (await c.query<{ status: string; deletedAt: Date | null }>(DELETE_SQL.companyForUpdate, [input.companyId])).rows[0];
    await c.query(DELETE_SQL.companySchedulesForUpdate, [input.companyId]);
    await assertCompanyNotMoving(viaClient(c), input.companyId); // card #613 3a
    await recheckActor(c, actor, true);
    if (co?.status === "erased") throw new CompanyErasedError(); // card #719 slice 2b
    if (!co || co.status !== "active") throw new DeleteError("Choose a company.", 400);
    if (!co.deletedAt) throw new DeleteError(COMPANY_NOT_DELETED, 409);
    await c.query(DELETE_SQL.restoreCompany, [input.companyId]);
    await c.query(DELETE_SQL.restoreCompanySchedules, [input.companyId]);
  });
  forgetScheduleList();
}

/** The people who would have no schedule left to open if these schedules were deleted: logins with an
 *  ACTIVE users row in one of them and in no other schedule that is open (ready, not deleted, nor its
 *  company). Sorted by name, then email. A role (server or company administrator) is not a schedule. */
export async function strandedLogins(scheduleIds: string[]): Promise<{ loginId: string; name: string; email: string | null }[]> {
  if (!scheduleIds.length) return [];
  const open = await dirPrisma().$queryRawUnsafe<{ id: string; schemaName: string }[]>(
    `SELECT s."id", s."schemaName" FROM yosched_dir."schedules" s JOIN yosched_dir."companies" c ON c."id" = s."companyId"
      WHERE s."status" = 'ready' AND s."deletedAt" IS NULL AND c."deletedAt" IS NULL
        AND to_regclass(format('%I."users"', s."schemaName")) IS NOT NULL ORDER BY s."id"`);
  const usable = open.filter((s) => SCHEMA_NAME_RE.test(s.schemaName) && s.schemaName !== "yosched_dir");
  if (!usable.length) return [];
  const chosen = new Set(scheduleIds);
  const parts = usable.map((s, i) =>
    `SELECT ${i}::int AS i, "loginId" FROM "${assertSchemaName(s.schemaName)}"."users" WHERE "isActive" AND "loginId" IS NOT NULL`);
  const inChosen = usable.flatMap((s, i) => (chosen.has(s.id) ? [i] : []));
  if (!inChosen.length) return [];
  return dirPrisma().$queryRawUnsafe<{ loginId: string; name: string; email: string | null }[]>(
    `WITH a AS (${parts.join(" UNION ALL ")})
     SELECT l."id" AS "loginId", l."name", l."email" FROM yosched_dir."logins" l
      WHERE EXISTS (SELECT 1 FROM a WHERE a."loginId" = l."id" AND a.i = ANY($1::int[]))
        AND NOT EXISTS (SELECT 1 FROM a WHERE a."loginId" = l."id" AND NOT (a.i = ANY($1::int[])))
      ORDER BY l."name", l."email" NULLS LAST, l."id"`, inChosen);
}

/** The status an API answers for a refusal from the work above (null: not a refusal, rethrow it). The
 *  routes answer { error: e.message } with it. */
export function deleteRefusalStatus(e: unknown): number | null {
  if (e instanceof DeleteError) return e.status;
  if (e instanceof ScheduleDeletedError || e instanceof CompanyDeletedError) return 410;
  if (e instanceof NotCompanyAdminError || e instanceof NotServerAdminError) return 403;
  if (e instanceof SessionEndedError) return 401;
  if (e instanceof ServerAdminGuardError || e instanceof ScheduleNotReadyError) return 409;
  return null;
}
