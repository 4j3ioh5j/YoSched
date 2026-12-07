// Card #753 slice C (C1 builds it, C2's deploy runs it with the app stopped): the first schedule's data moves
// out of schema public into its own area s_<id>, so it becomes an ordinary schedule (deletable, erasable).
// Same id, slug and addresses; the one change the app sees is the directory row's schemaName, written in the
// same transaction as the copy and only after every table was checked equal, row for row.
//
// Pure over a pg Client (the deploy tool and the tests give it one) and the migrations to build the new area from; it imports
// nothing the build generates (deploy.sh runs it before `pnpm build`).

import { mkdir, open, readdir, rename } from "node:fs/promises";
import path from "node:path";
import type { Client } from "pg";
import { appliedMigrations, buildPayload, readCatalog, replaceAll, type Db } from "../backup/engine";
import { EXCLUDED_TABLES, validatePayload } from "../backup/tables";
import { FIRST_SCHEDULE_ID } from "../directory/first-schedule";
import { assertSchemaName } from "../directory/db-url";
import { grantManualView, lockProvisioning, unlockProvisioning } from "../directory/provision-lock";
import { applyScheduleMigrations, type ScheduleMigration } from "../directory/schedule-migrate";

export const MOVED_SCHEMA = assertSchemaName(`s_${FIRST_SCHEDULE_ID}`);

/** Exit codes of `deploy-schedules.ts move-first` (deploy.sh reads them). */
export const MOVE_EXIT = { done: 0, notMoved: 10, filesLeft: 11 } as const;

/** The move failed before its commit point: nothing changed, the first schedule is still in public. */
export class MoveNotDoneError extends Error {
  constructor(m: string) { super(m); this.name = "MoveNotDoneError"; }
}

/** The tables the backup engine leaves out that belong to the schedule (copied by the move itself).
 *  _prisma_migrations is not copied: the new area has its own, from its migrate. */
export const COPIED_EXCLUDED = EXCLUDED_TABLES.filter((t) => t !== "_prisma_migrations");
/** The users columns a schedule backup blanks (engine NO_CREDENTIALS), copied by the move itself. */
export const USER_CREDENTIAL_COLUMNS = ["email", "passwordHash", "totpSecret", "totpEnabled", "failedAttempts", "lockedUntil", "mustChangePassword", "sessionVersion"] as const;

const qi = (n: string) => `"${n.replace(/"/g, '""')}"`;
const identity = { reveal: (s: string) => s, protect: (s: string) => s };

export type MoveHooks = {
  /** After the new area was made and migrated, before the copy transaction (tests stop a run here). */
  afterSchema?: () => Promise<void>;
  /** Inside the copy transaction, after the copy and before the check (tests plant a difference here). */
  beforeVerify?: (client: Client) => Promise<void>;
  /** After the commit, before the backup files move (tests stop a run here). */
  afterCommit?: () => Promise<void>;
};

export type MoveResult = { moved: boolean; already: boolean; filesMoved: number; filesLeft: string[] };

const asDb = (client: Client): Db => ({
  query: async <T,>(sql: string, ...p: unknown[]) => (await client.query(sql, p)).rows as T[],
  exec: async (sql: string, ...p: unknown[]) => (await client.query(sql, p)).rowCount ?? 0,
});

async function baseTables(client: Client, schema: string): Promise<string[]> {
  return (await client.query<{ t: string }>(`SELECT c."relname" AS t FROM pg_class c JOIN pg_namespace n ON n."oid" = c."relnamespace"
    WHERE n."nspname" = $1 AND c."relkind" IN ('r', 'p') AND c."relname" <> '_prisma_migrations' ORDER BY 1`, [schema])).rows.map((r) => r.t);
}
async function columns(client: Client, schema: string, table: string): Promise<string[]> {
  return (await client.query<{ c: string }>(`SELECT a."attname" || ' ' || format_type(a."atttypid", a."atttypmod") AS c FROM pg_attribute a
    WHERE a."attrelid" = format('%I.%I', $1::text, $2::text)::regclass AND a."attnum" > 0 AND NOT a."attisdropped" ORDER BY a."attname"`, [schema, table])).rows.map((r) => r.c);
}
async function contents(client: Client, schema: string, table: string): Promise<{ n: string; h: string }> {
  // to_jsonb renders every column (keys in a fixed order, whatever the column order), so two schemas built
  // by different paths compare equal exactly when every row and every value is.
  return (await client.query<{ n: string; h: string }>(`SELECT count(*)::text AS n,
    md5(coalesce(string_agg(to_jsonb(t)::text, E'\\n' ORDER BY to_jsonb(t)::text), '')) AS h FROM ${qi(schema)}.${qi(table)} t`)).rows[0];
}

/** Every base table of public (but _prisma_migrations) against the moved area: the same tables, the same
 *  columns and types, the same rows. Returns the differences (empty: equal). */
export async function compareSchemas(client: Client, from = "public", to: string = MOVED_SCHEMA): Promise<string[]> {
  const diffs: string[] = [];
  const a = await baseTables(client, from);
  const b = await baseTables(client, to);
  for (const t of a) if (!b.includes(t)) diffs.push(`${t}: missing in ${to}`);
  for (const t of b) if (!a.includes(t)) diffs.push(`${t}: missing in ${from}`);
  for (const t of a.filter((x) => b.includes(x))) {
    if ((await columns(client, from, t)).join(",") !== (await columns(client, to, t)).join(",")) { diffs.push(`${t}: columns differ`); continue; }
    const x = await contents(client, from, t);
    const y = await contents(client, to, t);
    if (x.n !== y.n) diffs.push(`${t}: ${x.n} rows in ${from}, ${y.n} in ${to}`);
    else if (x.h !== y.h) diffs.push(`${t}: rows differ`);
  }
  return diffs;
}

/** Card #753 slice C: the first schedule's backup files (the root of the backup folder, where they lived
 *  while the schedule was in public) into its own folder schedules/<id>/, where every other schedule's are.
 *  Only YoSched's backup files and their partials move; directory/, schedules/, the setup code and any key
 *  file stay. Safe to repeat. Returns the files moved and those left (a rename that failed). */
export async function moveRootBackupFiles(root: string): Promise<{ moved: number; left: string[] }> {
  let entries;
  try { entries = await readdir(root, { withFileTypes: true }); } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { moved: 0, left: [] };
    throw e;
  }
  const names = entries.filter((e) => e.isFile() && /\.yosched-backup(\.partial)?$/.test(e.name)).map((e) => e.name).sort();
  if (!names.length) return { moved: 0, left: [] };
  const dest = path.join(root, "schedules", FIRST_SCHEDULE_ID);
  await mkdir(dest, { recursive: true, mode: 0o700 });
  const left: string[] = [];
  let moved = 0;
  for (const n of names) {
    try { await rename(path.join(root, n), path.join(dest, n)); moved++; } catch { left.push(n); }
  }
  for (const d of [dest, path.join(root, "schedules"), root]) {
    const fh = await open(d, "r");
    try { await fh.sync(); } catch (e) {
      if (!["EINVAL", "ENOTSUP", "EOPNOTSUPP"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e;
    } finally { await fh.close(); }
  }
  return { moved, left };
}

/** The move (card #753 slice C, step by step in the approved plan):
 *  1. Under the provisioning lock. Nothing to do unless the first schedule is ready and its data is in public.
 *  2. A moved area left by a run that stopped before its commit point (no row names it) is dropped.
 *  3. The area is made and migrated as provisioning builds a new schedule (applyScheduleMigrations; the
 *     deploy tool gives it prisma/migrations read from disk, which it runs before the build), and the
 *     manual granted. A plain `prisma migrate deploy` can't build an empty area: one data migration
 *     refuses the default shift factors an earlier one seeded, which provisioning removes first.
 *  4. ONE transaction: the backup engine's copy (as a backup reads it and a restore writes it), plus what
 *     the engine leaves out (the excluded tables but _prisma_migrations, and users' sign-in columns); every
 *     table checked equal; then the directory row points at the new area. Any difference: rolled back.
 *  5. After the commit: the backup files into the schedule's own folder (also when an earlier run stopped
 *     between its commit and this step).
 *  public's rows are left as they are (the pre-move copy). */
export async function moveFirstSchedule(client: Client, o: { migrations: readonly ScheduleMigration[]; backupRoot: string; lockTimeout?: string; hooks?: MoveHooks }): Promise<MoveResult> {
  await lockProvisioning(client, o.lockTimeout ?? "6min");
  try {
    const row = (await client.query<{ schemaName: string; status: string }>(`SELECT "schemaName", "status" FROM yosched_dir."schedules" WHERE "id" = $1`, [FIRST_SCHEDULE_ID])).rows[0];
    if (!row || row.schemaName !== "public" || row.status !== "ready") {
      const files = row?.schemaName === MOVED_SCHEMA ? await moveRootBackupFiles(o.backupRoot) : { moved: 0, left: [] };
      return { moved: false, already: true, filesMoved: files.moved, filesLeft: files.left };
    }

    // 2. A leftover area: only when no directory row names it (the first schedule's still says public).
    const named = (await client.query(`SELECT 1 FROM yosched_dir."schedules" WHERE "schemaName" = $1`, [MOVED_SCHEMA])).rowCount;
    if (named) throw new MoveNotDoneError(`${MOVED_SCHEMA} is named by a schedule; nothing was changed`);
    await client.query(`DROP SCHEMA IF EXISTS ${qi(MOVED_SCHEMA)} CASCADE`);

    // 3. The area, from this build's migrations.
    try {
      await client.query(`CREATE SCHEMA ${qi(MOVED_SCHEMA)}`);
      try {
        await applyScheduleMigrations(client, MOVED_SCHEMA, o.migrations);
        await client.query(`SET search_path TO ${qi(MOVED_SCHEMA)}`);
        await grantManualView(asDb(client));
      } finally { await client.query(`RESET search_path`); }
    } catch (e) {
      throw new MoveNotDoneError(`the new storage area couldn't be made: ${e instanceof Error ? e.message : String(e)}`);
    }
    await o.hooks?.afterSchema?.();

    // 4. The copy, the check and the switch: one transaction.
    const db = asDb(client);
    await client.query("BEGIN");
    try {
      await client.query(`SET LOCAL lock_timeout = '60s'`);
      const still = (await client.query<{ schemaName: string; status: string }>(`SELECT "schemaName", "status" FROM yosched_dir."schedules" WHERE "id" = $1 FOR UPDATE`, [FIRST_SCHEDULE_ID])).rows[0];
      if (still?.schemaName !== "public" || still.status !== "ready") throw new MoveNotDoneError("the first schedule changed while it was being moved");
      await client.query(`SET LOCAL search_path TO public`);
      const fromTables = await baseTables(client, "public");
      await client.query(`LOCK TABLE ${fromTables.map((t) => `public.${qi(t)}`).join(", ")} IN SHARE MODE`); // nothing writes it meanwhile
      const fromCatalog = await readCatalog(db);
      const payload = await buildPayload(db, fromCatalog, await appliedMigrations(db), identity, { appVersion: "move", createdAt: new Date().toISOString() });
      await client.query(`SET LOCAL search_path TO ${qi(MOVED_SCHEMA)}`);
      const toCatalog = await readCatalog(db);
      validatePayload(payload, toCatalog, await appliedMigrations(db));
      await replaceAll(db, toCatalog, payload, identity, async () => {}, async () => {
        // Users' sign-in columns (the engine blanks them), while the tables' own triggers are paused.
        const set = USER_CREDENTIAL_COLUMNS.map((c) => `${qi(c)} = p.${qi(c)}`).join(", ");
        await client.query(`UPDATE ${qi(MOVED_SCHEMA)}."users" d SET ${set} FROM public."users" p WHERE d."id" = p."id"`);
      });
      // The tables the engine leaves out, column for column.
      for (const t of COPIED_EXCLUDED) {
        if (!fromTables.includes(t)) continue;
        const cols = (await client.query<{ c: string }>(`SELECT a."attname" AS c FROM pg_attribute a WHERE a."attrelid" = format('public.%I', $1::text)::regclass
          AND a."attnum" > 0 AND NOT a."attisdropped" ORDER BY a."attnum"`, [t])).rows.map((r) => qi(r.c)).join(", ");
        await client.query(`DELETE FROM ${qi(MOVED_SCHEMA)}.${qi(t)}`);
        await client.query(`INSERT INTO ${qi(MOVED_SCHEMA)}.${qi(t)} (${cols}) SELECT ${cols} FROM public.${qi(t)}`);
      }
      if (o.hooks?.beforeVerify) await o.hooks.beforeVerify(client);
      const diffs = await compareSchemas(client);
      if (diffs.length) throw new MoveNotDoneError(`the copy isn't equal to the first schedule (${diffs.slice(0, 5).join("; ")}); nothing was changed`);
      const n = (await client.query(`UPDATE yosched_dir."schedules" SET "schemaName" = $2, "updatedAt" = now() WHERE "id" = $1 AND "schemaName" = 'public'`, [FIRST_SCHEDULE_ID, MOVED_SCHEMA])).rowCount;
      if (n !== 1) throw new MoveNotDoneError("the first schedule's row changed while it was being moved");
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e instanceof MoveNotDoneError ? e : new MoveNotDoneError(e instanceof Error ? e.message : String(e));
    }
    await o.hooks?.afterCommit?.();

    // 5. The backup files.
    const files = await moveRootBackupFiles(o.backupRoot);
    return { moved: true, already: false, filesMoved: files.moved, filesLeft: files.left };
  } finally {
    await unlockProvisioning(client).catch(() => {});
  }
}
