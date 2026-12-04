import type { Db } from "../backup/engine";
import { reconcileServerSettingsAfterScheduleRestore } from "../backup/server-settings-restore";
import type { Client } from "pg";
import { SCHEMA_NAME_RE } from "../directory/db-url";
import { grantManualView, lockProvisioning, unlockProvisioning } from "../directory/provision-lock";

// Card #612 S3a (B11): the deploy's steps that touch the directory (prisma/deploy-schedules.ts
// runs them; deploy.sh calls that script). Pure over a Db, so the tests run them on a real Postgres.

export class DeployRefusedError extends Error {
  constructor(m: string) { super(m); this.name = "DeployRefusedError"; }
}

/** The ready schedules' schemas: the first schedule (public) first, then the others in id order. Card #612
 *  S3b: any number of ready schedules; the first one must be among them. A bad name, or no first schedule,
 *  refuses the deploy BEFORE the restart. */
export async function readySchemasForDeploy(db: Db): Promise<string[]> {
  const rows = await db.query<{ schemaName: string }>(`SELECT "schemaName" FROM yosched_dir."schedules" WHERE "status" = 'ready' ORDER BY "id"`);
  if (rows.length === 0) throw new DeployRefusedError("The directory lists no ready schedule. Nothing was restarted.");
  for (const r of rows) if (!SCHEMA_NAME_RE.test(r.schemaName) || r.schemaName === "yosched_dir") throw new DeployRefusedError(`A schedule has an invalid schema name. Nothing was restarted.`);
  const names = rows.map((r) => r.schemaName);
  if (!names.includes("public")) throw new DeployRefusedError("The first schedule isn't ready. Nothing was restarted.");
  return ["public", ...names.filter((n) => n !== "public")];
}

/** The schemas the plain `prisma migrate deploy` (schema public) doesn't cover. */
export function otherSchemas(schemas: string[]): string[] {
  return schemas.filter((s) => s !== "public");
}

/** After the schedule migrations, before the restart: the old build may have changed the first
 *  schedule's two security columns after the directory copied them. Take the stricter of the
 *  two (a legacy reading, as for an old backup), then the first schedule's copy follows the
 *  directory. From here on the mirror trigger carries every write. Idempotent. */
export async function reconcileSecurityForDeploy(db: Db): Promise<void> {
  const [{ p }] = await db.query<{ p: string | null }>(`SELECT to_regclass('public."scheduling_preferences"')::text AS p`);
  if (!p) return;
  const rows = await db.query<Record<string, unknown>>(`SELECT "requireTotp", "deviceTrustDays" FROM public."scheduling_preferences" WHERE "id" = 'default'`);
  await reconcileServerSettingsAfterScheduleRestore(db, { migrations: [], tables: { scheduling_preferences: rows } });
}

/** Card #612 S3b: the deploy's pass over every ready schedule but the first. It takes the provisioning
 *  lock first (waiting up to `lockTimeout` for a schedule being made), so a schedule made from the
 *  old build's migrations is migrated, never skipped. Per schedule: `migrate` (prisma migrate deploy on
 *  that schema), then the manual grant. The lock is released at the end. */
export async function migrateOthersForDeploy(client: Client, migrate: (schema: string) => void, lockTimeout = "6min"): Promise<string[]> {
  await lockProvisioning(client, lockTimeout);
  try {
    const db: Db = {
      query: async <T,>(sql: string, ...p: unknown[]) => (await client.query(sql, p)).rows as T[],
      exec: async (sql: string, ...p: unknown[]) => (await client.query(sql, p)).rowCount ?? 0,
    };
    const others = otherSchemas(await readySchemasForDeploy(db));
    for (const schema of others) {
      migrate(schema);
      await client.query(`SET search_path TO "${schema}"`);
      try { await grantManualView(db); } finally { await client.query(`RESET search_path`); }
    }
    return others;
  } finally {
    await unlockProvisioning(client).catch(() => {});
  }
}
