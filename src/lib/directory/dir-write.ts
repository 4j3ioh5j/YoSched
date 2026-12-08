import { dirPrisma } from "./client";
import { assertSchemaName, SCHEMA_NAME_RE } from "./db-url";

// Card #612 S3a (PLAN r5, R1″): every write to yosched_dir.logins and server_settings runs in
// dirWrite, which takes its locks in ONE order, the order every other writer already uses:
//
//   1. per ready schedule (id order): the schedule tables a directory transaction can touch
//      (DIR_TOUCHED_TABLES, in the restore's topological order), ROW EXCLUSIVE;
//   2. FOR UPDATE on the schedule users rows of the actor/target logins, in each ready schedule
//      (id order, rows ORDER BY id);
//   2b. (card #613 3a) the company_moves lock, when the write guards a company or freezes one;
//   3. the actor/target logins rows FOR UPDATE ORDER BY id;
//   4. the epoch (read after the row locks: a fresh snapshot), and the session recheck;
//   5. ONLY for a change that can remove a server administrator (setServerAdmin(false),
//      deleteLogin): the server-admins advisory lock, LAST;
//   6. the write.
//
// It matches a schedule edit (users row → at commit the advisory lock) and a restore (tables →
// logins → advisory). Card #753 slice C: the mirrors are gone (slice B), but a directory write still
// writes schedule users rows (access grants, renames) and directory restores and deletes lock these
// tables, so step 1 stays; no server setting is written into a schedule any more, so the first
// schedule's preferences row is no longer locked. The lock-order harness (src/lib/__tests__/lock-order-612.test.ts) runs the
// statements dirWritePlan builds, against every other writer, at every pause point.

/** The schedule tables a directory transaction can lock or write (access grants and renames write users
 *  rows; directory restores and deletes lock them), in the restore's topological order (checked by test
 *  against the catalog and against every directory trigger function). */
export const DIR_TOUCHED_TABLES = ["groups", "scheduling_preferences", "users"] as const;

/** The SQL of the server-admins lock. assert_usable_server_admin takes the same key. */
export const SERVER_ADMINS_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('yosched_dir:server-admins:', 0))`;

export type DirWriteOptions = {
  /** Every login the write locks: the actor's and the target's. */
  logins: string[];
  /** The write can remove a server administrator: take the server-admins lock last. */
  guarded?: boolean;
  /** Card #683: the write makes or renames a company (these ids; [] to make one), or (card #690) adds a
   *  company administrator (its foreign-key check holds the company row). Its locks come before the
   *  logins: companies (ROW EXCLUSIVE), these rows FOR UPDATE, company_addresses. */
  companies?: string[];
  /** Card #613 slice 3a: the company_moves lock, after the schedule-table and users-row locks and before the
   *  companies and logins. "guard": a guarded writer of a company's directory rows (ROW EXCLUSIVE; they never
   *  conflict with each other); "change": a freeze or an unfreeze (SHARE ROW EXCLUSIVE: it waits for every guarded
   *  write in flight, and every guarded write after it waits for it). */
  moves?: "guard" | "change";
};

export type PlanStep = { label: string; sql: string; params: unknown[] };
export type PlanSchedule = { id: string; schemaName: string; tables: readonly string[] };

const q = (s: string) => `"${assertSchemaName(s)}"`;

/** The statements dirWrite runs before its write, in order. Pure: the harness runs the same list. */
export function dirWritePlan(o: DirWriteOptions, schedules: PlanSchedule[]): PlanStep[] {
  const sorted = [...schedules].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const ids = [...new Set(o.logins)].sort();
  const steps: PlanStep[] = [];
  for (const s of sorted) {
    for (const t of DIR_TOUCHED_TABLES) {
      if (s.tables.includes(t)) steps.push({ label: `ROW EXCLUSIVE ${s.schemaName}.${t}`, sql: `LOCK TABLE ${q(s.schemaName)}."${t}" IN ROW EXCLUSIVE MODE`, params: [] });
    }
  }
  if (ids.length) {
    for (const s of sorted) {
      if (!s.tables.includes("users")) continue;
      steps.push({ label: `${s.schemaName}.users rows FOR UPDATE`, sql: `SELECT 1 FROM ${q(s.schemaName)}."users" WHERE "loginId" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, params: [ids] });
    }
  }
  if (o.moves) {
    steps.push(o.moves === "guard"
      ? { label: "ROW EXCLUSIVE company_moves", sql: `LOCK TABLE yosched_dir."company_moves" IN ROW EXCLUSIVE MODE`, params: [] }
      : { label: "SHARE ROW EXCLUSIVE company_moves", sql: `LOCK TABLE yosched_dir."company_moves" IN SHARE ROW EXCLUSIVE MODE`, params: [] });
  }
  if (o.companies) {
    steps.push({ label: "ROW EXCLUSIVE companies", sql: `LOCK TABLE yosched_dir."companies" IN ROW EXCLUSIVE MODE`, params: [] });
    const cs = [...new Set(o.companies)].sort();
    if (cs.length) steps.push({ label: "companies rows FOR UPDATE", sql: `SELECT 1 FROM yosched_dir."companies" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, params: [cs] });
    steps.push({ label: "ROW EXCLUSIVE company_addresses", sql: `LOCK TABLE yosched_dir."company_addresses" IN ROW EXCLUSIVE MODE`, params: [] });
  }
  if (ids.length) {
    steps.push({ label: "logins FOR UPDATE", sql: `SELECT "id", "sessionVersion", "isServerAdmin" FROM yosched_dir."logins" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR UPDATE`, params: [ids] });
  }
  steps.push({ label: "epoch", sql: `SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default'`, params: [] });
  if (o.guarded) steps.push({ label: "advisory", sql: SERVER_ADMINS_LOCK_SQL, params: [] });
  return steps;
}

/** The session that asked for the write, as its token names it (card #319 claims). */
export type ActorClaims = { loginId: string; sv: number | undefined; ep: string | undefined };

/** The actor's session no longer holds (a restore, a password change, a newer sign-in). */
export class SessionEndedError extends Error {
  constructor() { super("Your session ended. Sign in again."); this.name = "SessionEndedError"; }
}
/** The actor is no longer a server administrator. */
export class NotServerAdminError extends Error {
  constructor() { super("Only a server administrator can do this."); this.name = "NotServerAdminError"; }
}

export type DirTx = Parameters<Parameters<ReturnType<typeof dirPrisma>["$transaction"]>[0]>[0];
type LockedLogin = { id: string; sessionVersion: number; isServerAdmin: boolean };
export type DirWriteContext = { logins: Map<string, LockedLogin>; epoch: string | null };

/** Card #612 S3b: the FIRST statement of every directory write. It conflicts with the ROW EXCLUSIVE lock
 *  the ready flip takes first, so a write and a flip never interleave: the write either sees the new
 *  schedule ready or commits before the flip starts. */
export const SCHEDULES_SHARE_LOCK_SQL = `LOCK TABLE yosched_dir."schedules" IN SHARE MODE`;

/** The ready schedules, read FRESH under the SHARE lock (never the cache), and which DIR_TOUCHED tables
 *  each one has (a table not migrated yet is skipped). */
async function planSchedules(tx: DirTx): Promise<PlanSchedule[]> {
  await tx.$executeRawUnsafe(SCHEDULES_SHARE_LOCK_SQL);
  const ready = await tx.$queryRawUnsafe<{ id: string; schemaName: string }[]>(
    `SELECT "id", "schemaName" FROM yosched_dir."schedules" WHERE "status" = 'ready' ORDER BY "id"`);
  const out: PlanSchedule[] = [];
  for (const s of ready) {
    if (!SCHEMA_NAME_RE.test(s.schemaName) || s.schemaName === "yosched_dir") continue; // never reaches SQL
    const schema = assertSchemaName(s.schemaName);
    const rows = await tx.$queryRawUnsafe<{ t: string }[]>(
      `SELECT t FROM unnest($1::text[]) AS t WHERE to_regclass(format('%I.%I', $2::text, t)) IS NOT NULL`, [...DIR_TOUCHED_TABLES], schema);
    out.push({ id: s.id, schemaName: schema, tables: rows.map((r) => r.t) });
  }
  return out;
}

/** One directory write: the locks of dirWritePlan, the recheck of the actor's session (when
 *  there is one), then fn. A mismatch writes nothing. */
export async function dirWrite<T>(
  o: DirWriteOptions & { actor?: ActorClaims; requireServerAdmin?: boolean },
  fn: (tx: DirTx, ctx: DirWriteContext) => Promise<T>,
): Promise<T> {
  const logins = o.actor ? [...o.logins, o.actor.loginId] : o.logins;
  return dirPrisma().$transaction(async (tx) => {
    const plan = dirWritePlan({ ...o, logins }, await planSchedules(tx));
    const locked = new Map<string, LockedLogin>();
    let epoch: string | null = null;
    for (const step of plan) {
      if (step.label === "logins FOR UPDATE") {
        for (const r of await tx.$queryRawUnsafe<LockedLogin[]>(step.sql, ...step.params)) locked.set(r.id, r);
      } else if (step.label === "epoch") {
        epoch = (await tx.$queryRawUnsafe<{ epoch: string }[]>(step.sql))[0]?.epoch ?? null;
        if (o.actor) {
          const me = locked.get(o.actor.loginId);
          if (!me || me.sessionVersion !== o.actor.sv || epoch === null || epoch !== o.actor.ep) throw new SessionEndedError();
          if (o.requireServerAdmin && !me.isServerAdmin) throw new NotServerAdminError();
        }
      } else {
        await tx.$executeRawUnsafe(step.sql, ...step.params); // a lock: no rows to read (the advisory lock returns void)
      }
    }
    return fn(tx, { logins: locked, epoch });
  }, { timeout: 15_000, maxWait: 15_000 });
}
