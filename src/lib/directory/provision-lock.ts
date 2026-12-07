// Card #612 S3b: what the deploy tool shares with provisioning (the provisioning lock and the manual
// grant). deploy.sh runs that tool BEFORE `pnpm build` writes schedule-migrations.generated.ts, so this
// module must never import it, directly or through another module (deploy-cold-checkout-612 test).

import type { Client } from "pg";
import type { Db } from "@/lib/backup/engine";

const MANUAL_PERMISSION = "manual:view";
const MANUAL_GROUPS = ["Admin", "Super User", "Scheduler"];

/** Give the manual to the default groups of level 1 and up (Staff keeps its default). Safe to repeat:
 *  a group that already has it is left alone. Returns the number of groups changed. */
export async function grantManualView(db: Db): Promise<number> {
  return db.exec(`UPDATE "groups" SET "permissions" = array_append("permissions", $1)
    WHERE "name" = ANY($2::text[]) AND NOT ($1 = ANY("permissions"))`, MANUAL_PERMISSION, MANUAL_GROUPS);
}

/** The session advisory lock a provisioning run holds from start to finish: runs are one at a time, and
 *  a process that can take it knows no run is alive (on this database). */
export const PROVISION_LOCK_SQL = `hashtextextended('yosched:provision', 0)`;

/** Take the provisioning lock on this session, waiting at most `lockTimeout` (a Postgres interval). */
export async function lockProvisioning(client: Client, lockTimeout: string): Promise<void> {
  if (!/^\d+(ms|s|min)$/.test(lockTimeout)) throw new Error("bad lock timeout");
  await client.query(`SET lock_timeout = '${lockTimeout}'`);
  try { await client.query(`SELECT pg_advisory_lock(${PROVISION_LOCK_SQL})`); } finally { await client.query(`RESET lock_timeout`).catch(() => {}); }
}

/** Take it only if it is free right now: true means no run holds it (on this database). */
export async function tryLockProvisioning(client: Client): Promise<boolean> {
  return (await client.query<{ ok: boolean }>(`SELECT pg_try_advisory_lock(${PROVISION_LOCK_SQL}) ok`)).rows[0].ok;
}

/** Release it (a no-op when this session doesn't hold it). */
export async function unlockProvisioning(client: Client): Promise<void> {
  await client.query(`SELECT pg_advisory_unlock(${PROVISION_LOCK_SQL})`);
}

/** Card #753 slice C (card #760): the first-run lock. Taken FIRST, before any table lock, by every
 *  transaction that can make a schedule ready (the ready flip, rebuild Tx1, a company import's final
 *  transaction) and by the first-run ("initial") schedule restore, which fills the empty schedule. Held to
 *  commit, so a flip never reads the schedule half-filled, and no table is locked before the directory's
 *  schedules table (the order a directory migration uses: schedules, then schedule tables, then logins). */
/** Whether setup finished (card #753 E1: a server file at first-run step 1 writes it). */
export const SETUP_DONE_SQL = `SELECT "setupDoneAt" IS NOT NULL AS done FROM yosched_dir."server_settings" WHERE "id" = 'default'`;
export const FIRST_RUN_LOCK_SQL = `SELECT pg_advisory_xact_lock(hashtextextended('yosched_dir:first-run:', 0))`;
