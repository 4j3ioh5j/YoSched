// Card #612 S3b: building a new schedule's schema. The schema is made from THIS build's own migrations
// (schedule-migrations.generated.ts), applied the way `prisma migrate deploy` applies them, so the deploy's
// later `prisma migrate deploy ?schema=` runs find the history they expect.

import { assertCompanyNotMoving, viaClient } from "./company-moves";
import { randomBytes } from "node:crypto";
import pg, { type Client } from "pg";
import { defaultGroups } from "@/lib/default-groups";
import { assertSchemaName, poolConfigFor } from "./db-url";
import { listSchedules } from "./schedules";
import { CAN_MANAGE_COMPANY_ANY_SQL, CAN_MANAGE_COMPANY_SQL, NotCompanyAdminError } from "./company-admin";
import { CompanyDeletedError } from "./deleted-errors";
import { SCHEDULE_MIGRATIONS } from "./schedule-migrations.generated";
import { applyScheduleMigrations as applyMigrations, assertNewScheduleSchema, type ScheduleMigration } from "./schedule-migrate";
export { assertNewScheduleSchema } from "./schedule-migrate";
import { FIRST_RUN_LOCK_SQL, SETUP_DONE_SQL, grantManualView, lockProvisioning, tryLockProvisioning, unlockProvisioning } from "./provision-lock";
import { NotServerAdminError, SessionEndedError, type ActorClaims } from "./dir-write";

// The deploy tool runs before the build writes the generated migrations, so what it shares with
// provisioning lives in provision-lock.ts, which never imports them.
export { grantManualView, lockProvisioning, tryLockProvisioning, unlockProvisioning, PROVISION_LOCK_SQL } from "./provision-lock";

/** Apply this build's own bundled migrations to `schema` (see schedule-migrate.ts). */
export async function applyScheduleMigrations(client: Client, schema: string, migrations: readonly ScheduleMigration[] = SCHEDULE_MIGRATIONS): Promise<void> {
  await applyMigrations(client, schema, migrations);
}

/** Remove what a failed or abandoned run left: its schema and its directory row. Never touches a schedule
 *  that isn't still provisioning, nor a schema whose name isn't exactly s_<its id> (so never the first
 *  schedule's, the directory's or another schedule's). Runs in its own transaction on `client`. Returns
 *  true when it removed the run. */
export async function dropFailedProvisioning(client: Client, scheduleId: string): Promise<boolean> {
  await client.query("BEGIN");
  try {
    const row = (await client.query<{ schemaName: string; status: string }>(
      `SELECT "schemaName", status FROM yosched_dir.schedules WHERE id = $1 FOR UPDATE`, [scheduleId])).rows[0];
    if (!row || row.status !== "provisioning" || row.schemaName !== `s_${scheduleId}`) { await client.query("ROLLBACK"); return false; }
    const schema = assertNewScheduleSchema(row.schemaName);
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.query(`DELETE FROM yosched_dir.schedules WHERE id = $1`, [scheduleId]);
    await client.query("COMMIT");
    return true;
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** At startup: when no run holds the provisioning lock, every provisioning row is abandoned (its process
 *  died); remove each one. When a run is alive, do nothing. Returns the number removed. */
export async function cleanupAbandonedProvisioning(client: Client): Promise<number> {
  if (!(await tryLockProvisioning(client))) return 0;
  try {
    const ids = (await client.query<{ id: string }>(`SELECT id FROM yosched_dir.schedules WHERE status = 'provisioning' ORDER BY id`)).rows;
    let n = 0;
    for (const { id } of ids) if (await dropFailedProvisioning(client, id)) n++;
    // Card #612 S5b: a company import that died leaves its company 'importing'; once its schedules are gone,
    // it goes too (never one that still has a schedule).
    const companies = (await client.query<{ id: string }>(`SELECT id FROM yosched_dir.companies WHERE status = 'importing' ORDER BY id`)).rows;
    let c = 0;
    for (const { id } of companies) if (await dropFailedCompany(client, id)) c++;
    if (c) console.log(`[schedules] removed ${c} company(ies) left half-imported by a stopped server`);
    return n;
  } finally {
    await unlockProvisioning(client);
  }
}

/** Card #612 S5b: remove the company row a failed or abandoned company import left, only while it is still
 *  'importing' and has no schedule left. Returns true when it removed it. */
export async function dropFailedCompany(client: Client, companyId: string): Promise<boolean> {
  const r = await client.query(`DELETE FROM yosched_dir.companies c WHERE c.id = $1 AND c.status = 'importing'
    AND NOT EXISTS (SELECT 1 FROM yosched_dir.schedules s WHERE s."companyId" = c.id)`, [companyId]);
  return (r.rowCount ?? 0) > 0;
}

// --- Making a new schedule (card #612 S3b) ---

/** The company already has a schedule at this address. */
export class SlugTakenError extends Error {
  constructor() { super("That address is taken or was used before in this company."); this.name = "SlugTakenError"; }
}

/** A cuid-shaped id (lowercase letters and digits), so the schema name s_<id> passes SCHEMA_NAME_RE. */
export function newScheduleId(): string {
  const abc = "abcdefghijklmnopqrstuvwxyz0123456789";
  return "c" + [...randomBytes(24)].map((b) => abc[b % abc.length]).join("");
}

/** The whole run may take at most this long; then its connection is ended and the run cleaned up. */
export const PROVISION_TIMEOUT_MS = 5 * 60_000;

/** A connection of its own, outside every Prisma pool (the connection string without our search_path). */
export async function provisioningClient(): Promise<Client> {
  const c = new pg.Client({ connectionString: poolConfigFor("yosched_dir").connectionString });
  await c.connect();
  return c;
}

export type ProvisionHooks = {
  /** Runs on the provisioning connection (search_path = the new schema) after the migrations, before the
   *  flip: Copy fills the schema here. Tests inject failures and pauses here too. */
  beforeFlip?: (client: Client, schema: string) => Promise<void>;
  /** Copy keeps the source's groups as copied; a new, empty schedule gets today's defaults. */
  keepGroups?: boolean;
  /** Card #612 S5a: runs INSIDE the ready flip's transaction (search_path = the new schema), after links to
   *  deleted logins were cleared and before status = ready: Import records who it gave access here. A
   *  failure rolls the whole flip back. */
  inFlip?: (client: Client, scheduleId: string) => Promise<void>;
};

/** Make a schedule: its directory row (provisioning), its schema from this build's migrations, then the
 *  ready flip. One run at a time (the provisioning lock, held for the whole run). Any failure removes
 *  the row and the schema (guarded) and is logged, then thrown to the caller. */
export async function provisionSchedule(
  o: { companyId: string; name: string; slug: string; creator: { loginId: string; name: string } },
  hooks: ProvisionHooks = {},
): Promise<{ id: string; schemaName: string }> {
  const client = await provisioningClient();
  const timer = setTimeout(() => { void client.end().catch(() => {}); }, PROVISION_TIMEOUT_MS);
  const id = newScheduleId();
  const schema = assertNewScheduleSchema(`s_${id}`);
  let rowMade = false;
  try {
    await lockProvisioning(client, "60s");
    await client.query(`SET lock_timeout = '15s'; SET statement_timeout = '120s'`);
    await makeScheduleSchema(client, { id, companyId: o.companyId, slug: o.slug, name: o.name }, () => { rowMade = true; });
    if (hooks.beforeFlip) await hooks.beforeFlip(client, schema);
    await readyFlip(client, id, schema, { companyId: o.companyId, creator: o.creator, defaultGroups: !hooks.keepGroups, inFlip: hooks.inFlip });
    return { id, schemaName: schema };
  } catch (e) {
    console.error(`[schedules] making schedule ${id} ("${o.slug}") failed: ${e instanceof Error ? e.message : String(e)}`);
    if (rowMade) {
      const fresh = await provisioningClient();
      try { await dropFailedProvisioning(fresh, id); } catch (c) {
        console.error(`[schedules] cleanup of ${id} failed (the startup cleanup retries): ${c instanceof Error ? c.message : String(c)}`);
      } finally { await fresh.end().catch(() => {}); }
    }
    throw e;
  } finally {
    clearTimeout(timer);
    await unlockProvisioning(client).catch(() => {});
    await client.end().catch(() => {});
    await listSchedules({ fresh: true }).catch(() => {}); // this process's cache learns the new status now
  }
}

/** Card #612 S5b: a new schedule's directory row (provisioning) and its schema from this build's migrations,
 *  on the provisioning connection (which holds the lock). `onRow` runs once the row exists, so the caller
 *  knows to clean it up. A taken address → SlugTakenError. Leaves search_path at the new schema. */
export async function makeScheduleSchema(client: Client, o: { id: string; companyId: string; slug: string; name: string }, onRow?: () => void): Promise<string> {
  const schema = assertNewScheduleSchema(`s_${o.id}`);
  try {
    await client.query(`INSERT INTO yosched_dir.schedules ("id", "companyId", "slug", "name", "schemaName", "status", "updatedAt") VALUES ($1, $2, $3, $4, $5, 'provisioning', now())`,
      [o.id, o.companyId, o.slug, o.name, schema]);
  } catch (e) {
    if ((e as { code?: string }).code === "23505") throw new SlugTakenError();
    throw e;
  }
  onRow?.();
  await buildScheduleSchema(client, schema);
  return schema;
}

/** Card #686: create a new schedule's schema (which must not exist), migrate it and grant the manual
 *  view. Leaves search_path at the new schema. */
export async function buildScheduleSchema(client: Client, schema: string): Promise<void> {
  assertNewScheduleSchema(schema);
  await client.query(`CREATE SCHEMA "${schema}"`);
  await applyScheduleMigrations(client, schema);
  await grantManualView({
    query: async <T,>(sql: string, ...p: unknown[]) => (await client.query(sql, p)).rows as T[],
    exec: async (sql: string, ...p: unknown[]) => (await client.query(sql, p)).rowCount ?? 0,
  });
}

// --- Card #686: no schedule becomes ready while first-run setup is open ---

/** First-run setup is still open: the server's one ready schedule is empty. */
export class FirstRunOpenError extends Error {
  constructor() { super("Finish setting up this server first: restore the first schedule's backup, then try again."); this.name = "FirstRunOpenError"; }
}

export { FIRST_RUN_LOCK_SQL };

/** The schedules first-run setup looks at: ready and not deleted. */
export const FIRST_RUN_READY_SQL = `SELECT "id", "schemaName" FROM yosched_dir."schedules" WHERE "status" = 'ready' AND "deletedAt" IS NULL ORDER BY "id"`;
/** Rows of one schedule that mean it is in use (its users, staff and assignments). */
export const scheduleRowsSql = (schema: string) => {
  const s = `"${assertSchemaName(schema)}"`;
  return `SELECT ((SELECT count(*) FROM ${s}."users") + (SELECT count(*) FROM ${s}."staff") + (SELECT count(*) FROM ${s}."assignments"))::int AS n`;
};

/** Card #753 E1 (review r1): first-run setup was finished by a server backup at step 1, whatever the first
 *  schedule holds (empty, or erased in that file). Only step 1 writes it (set for a server file, cleared for a
 *  logins file), and only while the server has no login; so once anyone can sign in it never changes, and a
 *  read without a lock is current. */
export { SETUP_DONE_SQL }; // card #778: in provision-lock.ts (the backup service reads it without this module)
export async function setupDone(client: Pick<Client, "query">): Promise<boolean> {
  return (await client.query<{ done: boolean }>(SETUP_DONE_SQL)).rows[0]?.done === true;
}

/** AFTER the first-run lock and the schedules table lock: refuse while the server's one ready schedule is
 *  empty (first-run setup is open: its restore would close it), wherever that schedule's data lives. Its
 *  tables are counted without a lock of their own first: the only writer that fills an empty schedule
 *  during setup is the "initial" restore, which holds the first-run lock to its commit; any other write
 *  only closes setup, and a flip that misses it is refused and may be retried. */
export async function assertFirstRunClosed(client: Pick<Client, "query">): Promise<void> {
  if (await setupDone(client)) return; // card #753 E1: a server backup finished setup at step 1
  const ready = (await client.query<{ id: string; schemaName: string }>(FIRST_RUN_READY_SQL)).rows;
  if (ready.length !== 1) return;
  const n = (await client.query<{ n: number }>(scheduleRowsSql(ready[0].schemaName))).rows[0].n;
  if (n === 0) throw new FirstRunOpenError();
}

/** Card #686: the actor's session still holds and the actor is still a server administrator. Inside the
 *  caller's transaction, after its directory locks: the login row is held (KEY SHARE) until commit. */
export async function recheckServerAdmin(client: Pick<Client, "query">, actor: ActorClaims): Promise<{ name: string }> {
  const me = (await client.query<{ sessionVersion: number; isServerAdmin: boolean; name: string | null; email: string | null }>(
    `SELECT "sessionVersion", "isServerAdmin", "name", "email" FROM yosched_dir."logins" WHERE "id" = $1 FOR KEY SHARE`, [actor.loginId])).rows[0];
  const epoch = (await client.query<{ epoch: string }>(`SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default'`)).rows[0]?.epoch;
  if (!me || me.sessionVersion !== actor.sv || !epoch || epoch !== actor.ep) throw new SessionEndedError();
  if (!me.isServerAdmin) throw new NotServerAdminError();
  return { name: me.name || me.email || "Administrator" };
}

export type FlipOptions = {
  companyId: string;
  /** Card #753 E2: null only for a whole-server run (its RunAuthority was checked once, before its sign-ins step
   *  ended every session): no authority recheck here and no member added (the run restores the users rows). */
  creator: { loginId: string; name: string } | null;
  defaultGroups: boolean; inFlip?: ProvisionHooks["inFlip"];
  /** Card #686: the status the row must still have ('rebuilding' for a rebuilt schedule). */
  expected?: "provisioning" | "rebuilding";
  /** Card #686: recheck this session and server-administrator role inside the flip (Resume, rebuild). */
  serverAdmin?: ActorClaims;
};

/** The ready flip, one transaction. The first-run lock first (card #760); then the schedules table lock (ROW EXCLUSIVE conflicts with the SHARE lock every directory write takes first),
 *  then the row, then the logins the new schedule's users name (KEY SHARE: none can be deleted until
 *  commit). Links to a login that no longer exists are cleared. Then the default groups, the creator's
 *  access and status = ready. */
export async function readyFlip(client: Client, id: string, schema: string, o: FlipOptions): Promise<void> {
  await client.query("BEGIN");
  try {
    await client.query(FIRST_RUN_LOCK_SQL); // card #760: first, before any table lock
    await client.query(`LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`);
    const row = (await client.query<{ status: string }>(`SELECT "status" FROM yosched_dir."schedules" WHERE "id" = $1 FOR UPDATE`, [id])).rows[0];
    if (row?.status !== (o.expected ?? "provisioning")) throw new Error(`schedule ${id} is no longer being made`);
    // Card #613 3a: no new schedule, copy or import into a frozen company (its cleanup removes it). A rebuild
    // (expected "rebuilding", only rebuild.ts) recreates what a recovery file holds, and is never refused.
    if (o.expected !== "rebuilding") await assertCompanyNotMoving(viaClient(client), o.companyId);
    await assertFirstRunClosed(client);
    if (o.serverAdmin) await recheckServerAdmin(client, o.serverAdmin);
    await flipStepsFor(client, id, schema, o);
    await client.query(`UPDATE yosched_dir."schedules" SET "status" = 'ready', "updatedAt" = now() WHERE "id" = $1`, [id]);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** Card #612 S5b: the ready flip's steps for one schedule, INSIDE the caller's transaction (which already
 *  holds the schedules table lock and the row): the creator's authority rechecked, the default groups, the
 *  creator's access, links to deleted logins cleared, then inFlip. The company import runs these for every
 *  schedule in its one final transaction. */
export async function flipStepsFor(client: Client, id: string, schema: string, o: FlipOptions): Promise<void> {
  // Card #612 S4: the creator still holds the authority (server administrator, or an administrator
  // of this company). A role change runs in dirWrite, whose first lock (SHARE on schedules) conflicts
  // with ours: it committed before this read, or it waits until the flip has committed. The login row
  // is held (KEY SHARE) so it is not deleted before the creator's access is written.
  // Card #719: no new schedule in a deleted company (CAN_MANAGE_COMPANY_SQL skips one), except the schedules a
  // rebuild recreates (a server administrator, rechecked in the flip): a deleted company comes back deleted.
  const sql = o.expected === "rebuilding" && o.serverAdmin ? CAN_MANAGE_COMPANY_ANY_SQL : CAN_MANAGE_COMPANY_SQL;
  const may = o.creator ? await client.query(`${sql} FOR KEY SHARE OF l`, [o.creator.loginId, o.companyId]) : { rowCount: 1 };
  if (!may.rowCount) {
    const gone = (await client.query<{ d: boolean }>(`SELECT "deletedAt" IS NOT NULL AS d FROM yosched_dir."companies" WHERE "id" = $1`, [o.companyId])).rows[0]?.d;
    if (gone) throw new CompanyDeletedError();
    throw new NotCompanyAdminError();
  }
  await client.query(`SET LOCAL search_path TO "${schema}"`);
  if (o.defaultGroups) {
    for (const g of defaultGroups()) {
      await client.query(`INSERT INTO "groups" ("id", "name", "permissions", "level", "isSystem", "permissionsLocked", "updatedAt") VALUES ($1, $2, $3, $4, $5, $6, now())
        ON CONFLICT ("name") DO UPDATE SET "permissions" = EXCLUDED."permissions", "level" = EXCLUDED."level", "isSystem" = EXCLUDED."isSystem",
          "permissionsLocked" = EXCLUDED."permissionsLocked", "updatedAt" = now()`,
        [newScheduleId(), g.name, g.permissions, g.level, g.isSystem, g.permissionsLocked]);
    }
  }
  const admin = (await client.query<{ id: string }>(`SELECT "id" FROM "groups" WHERE "name" = 'Admin'`)).rows[0];
  if (!admin) throw new Error("the new schedule has no Admin group");
  if (o.creator) {
    const mine = await client.query(`UPDATE "users" SET "groupId" = $1, "isActive" = true, "updatedAt" = now() WHERE "loginId" = $2`, [admin.id, o.creator.loginId]);
    if (!mine.rowCount) {
      await client.query(`INSERT INTO "users" ("id", "name", "groupId", "loginId", "isActive", "updatedAt") VALUES ($1, $2, $3, $4, true, now())`,
        [newScheduleId(), o.creator.name, admin.id, o.creator.loginId]);
    }
  }
  const live = (await client.query<{ id: string }>(`SELECT "id" FROM yosched_dir."logins" WHERE "id" IN (SELECT "loginId" FROM "users" WHERE "loginId" IS NOT NULL) ORDER BY "id" FOR KEY SHARE`)).rows.map((r) => r.id);
  await client.query(`UPDATE "users" SET "loginId" = NULL, "isActive" = false, "updatedAt" = now() WHERE "loginId" IS NOT NULL AND NOT ("loginId" = ANY($1::text[]))`, [live]);
  if (o.inFlip) await o.inFlip(client, id);
}

/** At server start (instrumentation): remove the runs a dead process left. Never throws: a failure is
 *  logged and the next start tries again. */
export async function cleanupAbandonedOnStartup(): Promise<number> {
  let client: Client | null = null;
  try {
    client = await provisioningClient();
    const n = await cleanupAbandonedProvisioning(client);
    if (n) console.log(`[schedules] removed ${n} schedule(s) left half-made by a stopped server`);
    return n;
  } catch (e) {
    console.error(`[schedules] startup cleanup failed (retried at the next start): ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  } finally {
    await client?.end().catch(() => {});
  }
}
