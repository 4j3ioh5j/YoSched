import type { Client } from "pg";
import { assertCompanyNotMoving, viaClient } from "./company-moves";
import { dirPrisma } from "./client";
import { assertSchemaName, SCHEMA_NAME_RE } from "./db-url";
import { NotServerAdminError, SERVER_ADMINS_LOCK_SQL, SessionEndedError, type ActorClaims } from "./dir-write";
import {
  CompanyDeletedError, CompanyErasedError, COMPANY_ALREADY_ERASED, ScheduleDeletedError, ScheduleErasedError, SCHEDULE_ALREADY_ERASED,
} from "./deleted-errors";
import { assertAdminRemains, isServerAdminNow, named, recheckActor, withGates } from "./delete";
import { isDroppedRelation, retryOnceIfDropped } from "./db-errors";
import { OPEN_SCHEDULES_SQL, ROLE_HOLDERS_SQL, ServerAdminGuardError } from "./logins";
import { assertNewScheduleSchema, lockProvisioning, provisioningClient, unlockProvisioning } from "./provision";
import { ScheduleNotReadyError } from "./rename";
import { forgetScheduleList } from "./schedules";

// Card #719 slice 2b: erase for good. A server administrator erases a deleted schedule (whose company is not
// deleted) or a deleted company with all its schedules. The schedule's storage area (schema s_<id>) is
// dropped with everything in it; its directory row stays as a tombstone (status 'erased', erasedAt set,
// deletedAt kept) that keeps every address it ever had, so nothing new can ever take them. The first
// schedule (schema public) and its company are never erasable (a database trigger refuses it too, P0720).
//
// Order (src/lib/__tests__/lock-order-612.test.ts runs ERASE_SQL against every writer):
//   process: the route holds the "@directory" gate shared (a restore fence can't overlap); then the
//     exclusive gate of each schedule erased (id order); then, on erase's own connection, the provisioning
//     lock (a session lock, waited for up to 60 s), held for the whole run: deploy's migrate-others,
//     provisioning, copy, company import and rebuild hold it too, so none of them meets a dropped schema.
//   each schedule: ONE transaction (lock_timeout 15 s, statement_timeout 120 s):
//     1. the directory's schedules table SHARE ROW EXCLUSIVE (it conflicts with dirWrite's SHARE and the
//        ROW EXCLUSIVE of delete, restore, the ready flip and rename, so their reads of the 'ready' list,
//        which still holds deleted schedules, happen only after this commits);
//     2. the company row FOR SHARE (a company's final transaction: companies ROW EXCLUSIVE, the row FOR UPDATE);
//     3. the schedule row(s) FOR UPDATE, id order;
//     4. the actor's login FOR KEY SHARE with the session and server-administrator recheck;
//     5. the checks again, on the rows just read;
//     6. the state: status 'erased' and erasedAt (the row first, then the side effect);
//     7. DROP SCHEMA s_<id> CASCADE (only that exact name, never public or another schedule's);
//     8. the server-admins lock and assert_usable_server_admin LAST.
//   A failure anywhere rolls back the row and the DROP together: nothing is ever half erased.
// A company is one transaction per schedule (a DROP takes a lock per table, index and toast table: 50
// schedules at once could exhaust the lock table), then a final one: every schedule erased, its company
// administrators removed, the company erased. Every step that commits leaves a valid state, and the run is
// idempotent: "Erase for good" again finishes it.

export const CONFIRM_ERASE_SCHEDULE = "Type the schedule's name exactly to erase it.";
export const CONFIRM_ERASE_COMPANY = "Type the company's name exactly to erase it.";
export const FIRST_SCHEDULE_UNERASABLE = "This is the server's first schedule. It holds the server's sign-in and backup settings, so it can't be erased.";
export const FIRST_COMPANY_UNERASABLE = "This company holds the server's first schedule. That schedule holds the server's sign-in and backup settings, so the company can't be erased.";
export const SCHEDULE_NOT_DELETED_FOR_ERASE = "Only a deleted schedule can be erased. Delete it first.";
export const COMPANY_NOT_DELETED_FOR_ERASE = "Only a deleted company can be erased. Delete it first.";
export const ITS_COMPANY_DELETED = "Its company is deleted: erase or restore the company.";
export const UNFINISHED_REBUILD = "Finish or discard its unfinished rebuild first.";
export const ERASE_COMPANY_CHANGED = "The company changed while erasing it. Try again.";
export const ERASE_BUSY = "Another change to schedules is running. Try again in a minute.";
export const erasedPartly = (n: number, m: number) => `Erased ${n} of ${m} schedules; the others are still deleted. Try again.`;

/** A refusal with the status the API answers and the sentence the page shows. */
export class EraseError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "EraseError"; }
}

/** The statements, shared with the lock-order harness. */
export const ERASE_SQL = {
  lockSchedules: `LOCK TABLE yosched_dir."schedules" IN SHARE ROW EXCLUSIVE MODE`,
  lockCompanies: `LOCK TABLE yosched_dir."companies" IN ROW EXCLUSIVE MODE`,
  companyForShare: `SELECT "name", "slug", "status", "deletedAt" FROM yosched_dir."companies" WHERE "id" = $1 FOR SHARE`,
  companyForUpdate: `SELECT "name", "slug", "status", "deletedAt" FROM yosched_dir."companies" WHERE "id" = $1 FOR UPDATE`,
  scheduleForUpdate: `SELECT "companyId", "status", "name", "slug", "schemaName", "deletedAt" FROM yosched_dir."schedules" WHERE "id" = $1 FOR UPDATE`,
  companySchedulesForUpdate: `SELECT "id", "status", "schemaName", "deletedAt" FROM yosched_dir."schedules" WHERE "companyId" = $1 ORDER BY "id" FOR UPDATE`,
  actorLogin: `SELECT "sessionVersion", "isServerAdmin" FROM yosched_dir."logins" WHERE "id" = $1 FOR KEY SHARE`,
  epoch: `SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default'`,
  eraseSchedule: `UPDATE yosched_dir."schedules" SET "status" = 'erased', "erasedAt" = now(), "updatedAt" = now() WHERE "id" = $1 AND "status" = 'ready'`,
  /** Then `DROP SCHEMA IF EXISTS "s_<id>" CASCADE` (dropSchemaSql). */
  deleteCompanyAdmins: `DELETE FROM yosched_dir."company_admins" WHERE "companyId" = $1`,
  eraseCompany: `UPDATE yosched_dir."companies" SET "status" = 'erased', "erasedAt" = now(), "updatedAt" = now() WHERE "id" = $1 AND "status" = 'active'`,
  serverAdminsLock: SERVER_ADMINS_LOCK_SQL,
  assert: `SELECT yosched_dir.assert_usable_server_admin()`,
} as const;

/** Step 7's statement: only exactly s_<id> (never public, the directory or another schedule's). */
export function dropSchemaSql(id: string, schemaName: string): string {
  if (schemaName !== `s_${id}`) throw new Error(`Not this schedule's own storage area: ${JSON.stringify(schemaName)}`);
  return `DROP SCHEMA IF EXISTS "${assertNewScheduleSchema(schemaName)}" CASCADE`;
}

/** Tests only: pause or fail at fixed points of a run. */
export type EraseHooks = {
  /** In a schedule's transaction, after its locks and checks, before the write. */
  beforeWrite?: (c: Client, scheduleId: string) => Promise<void>;
  /** In a schedule's transaction, after the DROP and the admin check, before COMMIT. */
  beforeCommit?: (c: Client, scheduleId: string) => Promise<void>;
  /** After a schedule's transaction committed (a company run: before the next one). */
  afterSchedule?: (scheduleId: string) => Promise<void>;
};

const isLockTimeout = (e: unknown) => (e as { code?: string } | null)?.code === "55P03";

/** The run's connection: the provisioning lock (up to 60 s; else busy), its timeouts. */
async function withEraseClient<T>(fn: (c: Client) => Promise<T>): Promise<T> {
  const client = await provisioningClient();
  try {
    try { await lockProvisioning(client, "60s"); } catch (e) { if (isLockTimeout(e)) throw new EraseError(ERASE_BUSY, 503); throw e; }
    await client.query(`SET lock_timeout = '15s'; SET statement_timeout = '120s'`);
    return await fn(client);
  } finally {
    await unlockProvisioning(client).catch(() => {});
    await client.end().catch(() => {});
  }
}

/** One transaction on the run's client (rolled back on any error; a lock wait that ran out is busy). */
async function tx<T>(c: Client, fn: () => Promise<T>): Promise<T> {
  await c.query("BEGIN");
  try {
    const out = await fn();
    await c.query("COMMIT");
    return out;
  } catch (e) {
    await c.query("ROLLBACK").catch(() => {});
    if (isLockTimeout(e)) throw new EraseError(ERASE_BUSY, 503);
    throw e;
  }
}

type ScheduleFacts = { status: string; name: string; schemaName: string; deletedAt: Date | null; companyDeletedAt: Date | null; companyStatus: string };

/** Section 1's checks of one schedule erased on its own (before the locks, and again under them). */
function checkSchedule(s: ScheduleFacts, confirmName: unknown): void {
  if (s.status === "erased" || s.companyStatus === "erased") throw new ScheduleErasedError(SCHEDULE_ALREADY_ERASED);
  if (s.schemaName === "public") throw new EraseError(FIRST_SCHEDULE_UNERASABLE, 409);
  if (!s.deletedAt && !s.companyDeletedAt) throw new EraseError(SCHEDULE_NOT_DELETED_FOR_ERASE, 409);
  if (s.companyDeletedAt) throw new EraseError(ITS_COMPANY_DELETED, 409);
  if (s.status === "provisioning" || s.status === "rebuilding") throw new EraseError(UNFINISHED_REBUILD, 409);
  if (s.status !== "ready") throw new ScheduleNotReadyError();
  if (!named(confirmName, s.name)) throw new EraseError(CONFIRM_ERASE_SCHEDULE, 400);
}

/** Steps 4 to 8 of one schedule's transaction, its rows locked (steps 1 to 3) by the caller. */
async function eraseLocked(c: Client, actor: ActorClaims, id: string, schemaName: string, hooks: EraseHooks): Promise<void> {
  if (hooks.beforeWrite) await hooks.beforeWrite(c, id);
  const n = (await c.query(ERASE_SQL.eraseSchedule, [id])).rowCount;
  if (n !== 1) throw new ScheduleNotReadyError();
  await c.query(dropSchemaSql(id, schemaName));
  await assertAdminRemains(c);
  if (hooks.beforeCommit) await hooks.beforeCommit(c, id);
}

/** Erase one deleted schedule (its company not deleted). Server administrators only. Refusals:
 *  EraseError (400 no such schedule or the typed name, 409 not deleted / its company deleted / the first
 *  schedule / an unfinished rebuild, 503 busy), ScheduleErasedError (410), NotServerAdminError (403),
 *  SessionEndedError (401), ServerAdminGuardError (409). */
export async function eraseSchedule(actor: ActorClaims, input: { scheduleId: string; confirmName: unknown }, hooks: EraseHooks = {}): Promise<void> {
  // Checked first without locks (a refusal never waits for the gate), then again under them.
  const pre = await dirPrisma().schedule.findUnique({ where: { id: input.scheduleId }, select: {
    status: true, name: true, schemaName: true, deletedAt: true, company: { select: { deletedAt: true, status: true } } } });
  if (!pre) throw new EraseError("Choose a schedule.", 400);
  if (!(await isServerAdminNow(actor.loginId))) throw new NotServerAdminError();
  checkSchedule({ ...pre, companyDeletedAt: pre.company.deletedAt, companyStatus: pre.company.status }, input.confirmName);

  let slug = "";
  await withGates([input.scheduleId], () => withEraseClient((c) => tx(c, async () => {
    await c.query(ERASE_SQL.lockSchedules);
    const pre2 = (await c.query<{ companyId: string }>(`SELECT "companyId" FROM yosched_dir."schedules" WHERE "id" = $1`, [input.scheduleId])).rows[0];
    if (!pre2) throw new EraseError("Choose a schedule.", 400);
    const co = (await c.query<{ status: string; deletedAt: Date | null }>(ERASE_SQL.companyForShare, [pre2.companyId])).rows[0];
    const row = (await c.query<{ companyId: string; status: string; name: string; slug: string; schemaName: string; deletedAt: Date | null }>(
      ERASE_SQL.scheduleForUpdate, [input.scheduleId])).rows[0];
    await assertCompanyNotMoving(viaClient(c), pre2.companyId); // card #613 3a: before the login
    await recheckActor(c, actor, true);
    if (!row || !co || row.companyId !== pre2.companyId) throw new EraseError("Choose a schedule.", 400);
    checkSchedule({ ...row, companyDeletedAt: co.deletedAt, companyStatus: co.status }, input.confirmName);
    slug = row.slug;
    await eraseLocked(c, actor, input.scheduleId, row.schemaName, hooks);
  })));
  forgetScheduleList();
  console.log(`[schedules] erased schedule ${input.scheduleId} (${slug}) by login ${actor.loginId}`);
  if (hooks.afterSchedule) await hooks.afterSchedule(input.scheduleId);
}

type CompanyFacts = { status: string; name: string; deletedAt: Date | null };
type CompanyScheduleRow = { id: string; status: string; schemaName: string; deletedAt: Date | null };

/** Section 1's checks of a company (before the locks, and again under them). */
function checkCompany(co: CompanyFacts, rows: CompanyScheduleRow[], confirmName: unknown): void {
  if (co.status === "erased") throw new CompanyErasedError(COMPANY_ALREADY_ERASED);
  if (co.status !== "active") throw new EraseError("Choose a company.", 400);
  if (rows.some((r) => r.schemaName === "public")) throw new EraseError(FIRST_COMPANY_UNERASABLE, 409);
  if (!co.deletedAt) throw new EraseError(COMPANY_NOT_DELETED_FOR_ERASE, 409);
  if (rows.some((r) => r.status === "provisioning" || r.status === "rebuilding")) throw new EraseError(UNFINISHED_REBUILD, 409);
  if (!named(confirmName, co.name)) throw new EraseError(CONFIRM_ERASE_COMPANY, 400);
}

/** Erase a deleted company with every schedule of it (deleted with it, deleted on its own before, or erased
 *  already), then the company. Server administrators only. A run that stops part way answers 503 with
 *  how many are erased (each erased one stays erased; the others stay deleted); erasing again finishes it. */
export async function eraseCompany(actor: ActorClaims, input: { companyId: string; confirmName: unknown }, hooks: EraseHooks = {}): Promise<void> {
  const pre = await dirPrisma().company.findUnique({ where: { id: input.companyId }, select: { name: true, slug: true, status: true, deletedAt: true } });
  if (!pre) throw new EraseError("Choose a company.", 400);
  if (!(await isServerAdminNow(actor.loginId))) throw new NotServerAdminError();
  const listed = async () => dirPrisma().schedule.findMany({ where: { companyId: input.companyId }, select: { id: true, status: true, schemaName: true, deletedAt: true }, orderBy: { id: "asc" } });
  checkCompany(pre, await listed(), input.confirmName);

  for (let attempt = 0; attempt < 2; attempt++) {
    const all = await listed();
    const ids = all.map((s) => s.id);
    let erasedNow = 0;
    const done = await withGates(ids, () => withEraseClient(async (c) => {
      // One transaction per schedule not erased yet (id order).
      for (const s of all.filter((x) => x.status !== "erased")) {
        try {
          await tx(c, async () => {
            await c.query(ERASE_SQL.lockSchedules);
            const co = (await c.query<CompanyFacts>(ERASE_SQL.companyForShare, [input.companyId])).rows[0];
            const row = (await c.query<{ companyId: string; status: string; schemaName: string; deletedAt: Date | null }>(ERASE_SQL.scheduleForUpdate, [s.id])).rows[0];
            await assertCompanyNotMoving(viaClient(c), input.companyId); // card #613 3a
            await recheckActor(c, actor, true);
            if (!co) throw new EraseError("Choose a company.", 400);
            checkCompany(co, row ? [{ id: s.id, ...row }] : [], input.confirmName);
            if (!row || row.companyId !== input.companyId) throw new EraseError(ERASE_COMPANY_CHANGED, 409);
            if (row.status === "erased") return;
            if (row.status !== "ready" || !row.deletedAt) throw new EraseError(ERASE_COMPANY_CHANGED, 409);
            await eraseLocked(c, actor, s.id, row.schemaName, hooks);
            erasedNow++;
          });
        } catch (e) {
          if (erasedNow === 0) throw e;
          const n = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM yosched_dir."schedules" WHERE "companyId" = $1 AND "status" = 'erased'`, [input.companyId]).catch(() => null))?.rows[0]?.n ?? erasedNow;
          console.error(`[schedules] erasing company ${input.companyId} stopped after ${n} of ${all.length} schedules: ${e instanceof Error ? e.message : String(e)}`);
          throw new EraseError(erasedPartly(n, all.length), 503);
        }
        console.log(`[schedules] erased schedule ${s.id} (of company ${input.companyId}) by login ${actor.loginId}`);
        if (hooks.afterSchedule) {
          try { await hooks.afterSchedule(s.id); } catch (e) {
            const n = (await c.query<{ n: number }>(`SELECT count(*)::int AS n FROM yosched_dir."schedules" WHERE "companyId" = $1 AND "status" = 'erased'`, [input.companyId])).rows[0].n;
            console.error(`[schedules] erasing company ${input.companyId} stopped after ${n} of ${all.length} schedules: ${e instanceof Error ? e.message : String(e)}`);
            throw new EraseError(erasedPartly(n, all.length), 503);
          }
        }
      }
      // The final transaction: every schedule erased, the administrators gone, the company erased.
      return tx(c, async () => {
        await c.query(ERASE_SQL.lockSchedules);
        await c.query(ERASE_SQL.lockCompanies);
        const co = (await c.query<CompanyFacts>(ERASE_SQL.companyForUpdate, [input.companyId])).rows[0];
        const rows = (await c.query<CompanyScheduleRow>(ERASE_SQL.companySchedulesForUpdate, [input.companyId])).rows;
        await assertCompanyNotMoving(viaClient(c), input.companyId); // card #613 3a
        await recheckActor(c, actor, true);
        if (!co) throw new EraseError("Choose a company.", 400);
        checkCompany(co, rows, input.confirmName);
        if (rows.some((r) => r.status !== "erased") || rows.map((r) => r.id).join() !== ids.join()) return false; // one was added or changed: once more
        await c.query(ERASE_SQL.deleteCompanyAdmins, [input.companyId]);
        const n = (await c.query(ERASE_SQL.eraseCompany, [input.companyId])).rowCount;
        if (n !== 1) throw new EraseError(ERASE_COMPANY_CHANGED, 409);
        await assertAdminRemains(c);
        return true;
      });
    }));
    forgetScheduleList();
    if (done) {
      console.log(`[schedules] erased company ${input.companyId} (${pre.slug}) by login ${actor.loginId}`);
      return;
    }
  }
  throw new EraseError(ERASE_COMPANY_CHANGED, 409);
}

// --- What the panel shows before an erase (server administrators) ---

export type ErasePreview = {
  kind: "schedule" | "company"; id: string; name: string;
  /** "<company>/<schedule>" for a schedule, "<company>" for a company. */
  address: string;
  /** People who could open only this schedule (these schedules); a role (server or company administrator) excluded. */
  people: { name: string; email: string }[];
  /** A company: its schedules not erased yet (alone: deleted on its own before the company). A schedule: []. */
  schedules: { name: string; alone: boolean }[];
  /** A company: its administrators (they lose the role). A schedule: []. */
  companyAdmins: { name: string; email: string }[];
};

/** The logins with an active users row in one of these (deleted) schedules and none in an open schedule,
 *  and no role. Kept by the erase (they keep their sign-in; it opens nothing). Name, then email. */
async function onlyHere(schemas: string[]): Promise<{ name: string; email: string }[]> {
  const usable = schemas.filter((s) => SCHEMA_NAME_RE.test(s) && s !== "yosched_dir" && s !== "public");
  if (!usable.length) return [];
  const present = (await dirPrisma().$queryRawUnsafe<{ s: string }[]>(
    `SELECT s FROM unnest($1::text[]) AS s WHERE to_regclass(format('%I."users"', s)) IS NOT NULL`, usable)).map((r) => r.s);
  if (!present.length) return [];
  const here = present.map((s) => `SELECT "loginId" FROM "${assertSchemaName(s)}"."users" WHERE "isActive" AND "loginId" IS NOT NULL`).join(" UNION ALL ");
  const open = (await dirPrisma().$queryRawUnsafe<{ schemaName: string }[]>(OPEN_SCHEDULES_SQL)).map((r) => assertSchemaName(r.schemaName)).filter((s) => s !== "yosched_dir");
  const elsewhere = open.map((s) => `SELECT "loginId" FROM "${s}"."users" WHERE "isActive" AND "loginId" IS NOT NULL`).join(" UNION ALL ");
  const rows = await dirPrisma().$queryRawUnsafe<{ name: string; email: string | null }[]>(
    `SELECT l."name", l."email" FROM yosched_dir."logins" l
      WHERE l."id" IN (${here})
        ${elsewhere ? `AND l."id" NOT IN (SELECT "loginId" FROM (${elsewhere}) e)` : ""}
        AND l."id" NOT IN (${ROLE_HOLDERS_SQL})
      ORDER BY l."name", l."email" NULLS LAST, l."id"`);
  return rows.map((r) => ({ name: r.name, email: r.email ?? "" }));
}

/** The panel's facts. Refusals as eraseSchedule / eraseCompany would refuse (without the typed name);
 *  EraseError 404 when there is no such schedule or company. The caller checked the server administrator. */
export async function erasePreview(kind: "schedule" | "company", id: string): Promise<ErasePreview> {
  // An erase may drop a schema between this read's list and its users read: read again once.
  return retryOnceIfDropped(async () => {
    if (kind === "schedule") {
      const s = await dirPrisma().schedule.findUnique({ where: { id }, select: {
        name: true, slug: true, status: true, schemaName: true, deletedAt: true, company: { select: { slug: true, deletedAt: true, status: true } } } });
      if (!s) throw new EraseError("This schedule was not found.", 404);
      checkSchedule({ ...s, companyDeletedAt: s.company.deletedAt, companyStatus: s.company.status }, s.name);
      return { kind, id, name: s.name, address: `${s.company.slug}/${s.slug}`, people: await onlyHere([s.schemaName]), schedules: [], companyAdmins: [] };
    }
    const co = await dirPrisma().company.findUnique({ where: { id }, select: { name: true, slug: true, status: true, deletedAt: true } });
    if (!co) throw new EraseError("This company was not found.", 404);
    const rows = await dirPrisma().schedule.findMany({ where: { companyId: id }, select: { id: true, name: true, status: true, schemaName: true, deletedAt: true, deletedWithCompany: true }, orderBy: [{ name: "asc" }, { id: "asc" }] });
    checkCompany(co, rows, co.name);
    const left = rows.filter((r) => r.status !== "erased");
    const admins = await dirPrisma().$queryRawUnsafe<{ name: string; email: string | null }[]>(
      `SELECT l."name", l."email" FROM yosched_dir."company_admins" ca JOIN yosched_dir."logins" l ON l."id" = ca."loginId"
        WHERE ca."companyId" = $1 ORDER BY l."name", l."email" NULLS LAST, l."id"`, id);
    return {
      kind, id, name: co.name, address: co.slug,
      people: await onlyHere(left.map((r) => r.schemaName)),
      schedules: left.map((r) => ({ name: r.name, alone: !r.deletedWithCompany })),
      companyAdmins: admins.map((a) => ({ name: a.name, email: a.email ?? "" })),
    };
  });
}

/** The status an API answers for a refusal from the work above (null: not a refusal, rethrow it). */
export function eraseRefusalStatus(e: unknown): number | null {
  if (e instanceof EraseError) return e.status;
  if (e instanceof ScheduleDeletedError || e instanceof CompanyDeletedError) return 410; // the erased ones too
  if (e instanceof NotServerAdminError) return 403;
  if (e instanceof SessionEndedError) return 401;
  if (e instanceof ServerAdminGuardError || e instanceof ScheduleNotReadyError) return 409;
  if (isDroppedRelation(e)) return 503;
  return null;
}
