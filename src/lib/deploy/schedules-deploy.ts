import type { Db } from "../backup/engine";
import type { Client } from "pg";
import { SCHEMA_NAME_RE } from "../directory/db-url";
import { grantManualView, lockProvisioning, unlockProvisioning } from "../directory/provision-lock";
import { COMPANY_ONLY_RESERVED } from "../address";

// Card #612 S3a (B11): the deploy's steps that touch the directory (prisma/deploy-schedules.ts
// runs them; deploy.sh calls that script). Pure over a Db, so the tests run them on a real Postgres.

export class DeployRefusedError extends Error {
  constructor(m: string) { super(m); this.name = "DeployRefusedError"; }
}

/** Card #613: a company that is here or deleted (Restore brings it back with its address) must not use an
 *  address this YoSched's own pages take (/admin/server, /admin/servers, /admin/companies): its page would
 *  be hidden. Refused before the build. An old (retired) address and an erased company's tombstone only
 *  reserve or forward, so they pass, as in the server backup's own check (directory-meta). */
export async function refuseReservedCompanyAddresses(db: Db): Promise<void> {
  const rows = await db.query<{ slug: string; name: string }>(
    `SELECT slug, name FROM yosched_dir."companies" WHERE "erasedAt" IS NULL AND slug = ANY($1::text[]) ORDER BY slug`, [...COMPANY_ONLY_RESERVED]);
  if (rows.length) {
    throw new DeployRefusedError(`A company uses a web address YoSched now keeps for its own pages: ${rows.map((r) => `${r.name} (/${r.slug})`).join(", ")}. `
      + `Rename that company first (bring it back first if it was deleted), then deploy again. Nothing was restarted.`);
  }
}

/** The ready schedules' schemas: public first when a schedule's data is still there, then the others in id
 *  order. A bad name refuses the deploy BEFORE the restart. Card #753 slice C: any number of ready schedules,
 *  zero included (every company may be deleted), and none needs to be in public (the first one moves out). */
export async function readySchemasForDeploy(db: Db): Promise<string[]> {
  const rows = await db.query<{ schemaName: string }>(`SELECT "schemaName" FROM yosched_dir."schedules" WHERE "status" = 'ready' ORDER BY "id"`);
  for (const r of rows) if (!SCHEMA_NAME_RE.test(r.schemaName) || r.schemaName === "yosched_dir") throw new DeployRefusedError(`A schedule has an invalid schema name. Nothing was restarted.`);
  const names = rows.map((r) => r.schemaName);
  return names.includes("public") ? ["public", ...names.filter((n) => n !== "public")] : names;
}

/** The schemas the plain `prisma migrate deploy` (schema public) doesn't cover. */
export function otherSchemas(schemas: string[]): string[] {
  return schemas.filter((s) => s !== "public");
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
