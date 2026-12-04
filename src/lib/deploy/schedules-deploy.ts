import type { Db } from "../backup/engine";
import { reconcileServerSettingsAfterScheduleRestore } from "../backup/server-settings-restore";
import { SCHEMA_NAME_RE } from "../directory/db-url";

// Card #612 S3a (B11): the deploy's steps that touch the directory (prisma/deploy-schedules.ts
// runs them; deploy.sh calls that script). Pure over a Db, so the tests run them on a real Postgres.

export class DeployRefusedError extends Error {
  constructor(m: string) { super(m); this.name = "DeployRefusedError"; }
}

/** The ready schedules' schemas, in id order. This release serves at most one ready schedule
 *  (S3b adds creating more); more than one, or none, refuses the deploy BEFORE the restart. */
export async function readySchemasForDeploy(db: Db): Promise<string[]> {
  const rows = await db.query<{ schemaName: string }>(`SELECT "schemaName" FROM yosched_dir."schedules" WHERE "status" = 'ready' ORDER BY "id"`);
  if (rows.length === 0) throw new DeployRefusedError("The directory lists no ready schedule. Nothing was restarted.");
  if (rows.length > 1) throw new DeployRefusedError(`The directory lists ${rows.length} ready schedules; this release serves one. Nothing was restarted.`);
  for (const r of rows) if (!SCHEMA_NAME_RE.test(r.schemaName) || r.schemaName === "yosched_dir") throw new DeployRefusedError(`A schedule has an invalid schema name. Nothing was restarted.`);
  return rows.map((r) => r.schemaName);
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
