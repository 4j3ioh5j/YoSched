import type { Client } from "pg";
import { assertSchemaName } from "./db-url";

// Card #753 slice D2: who else uses a login. A company restore writes sign-in details only to a login that
// belongs to that company alone, and the recovery of a failed restore removes a login it made only when
// nothing at all uses it. One reader for both, so "used" means the same on every path: a Server Admin, an
// administrator of a company, or a users row (active or not) in a schedule's users table, deleted schedules
// included (a restore brings them back with their rows). Erased schedules have no tables left.

export type LoginUse = "a Server Admin" | "an administrator of another company" | "in a schedule of another company"
  | "an administrator of a company" | "in a schedule";

type Q = Pick<Client, "query">;

/** The schedules whose users tables count: every one that has its tables (not erased), optionally all but one
 *  company's. Read on the caller's connection (a restore reads it inside its directory transaction). */
async function scheduleTables(c: Q, exceptCompanyId: string | null): Promise<string[]> {
  const rows = (await c.query<{ schemaName: string }>(
    `SELECT s."schemaName" FROM yosched_dir."schedules" s
      WHERE s."status" IN ('ready', 'archived') AND ($1::text IS NULL OR s."companyId" <> $1)
        AND to_regclass(format('%I."users"', s."schemaName")) IS NOT NULL
      ORDER BY s."id"`, [exceptCompanyId])).rows;
  return rows.map((r) => assertSchemaName(r.schemaName)).filter((s) => s !== "yosched_dir");
}

async function uses(c: Q, loginIds: string[], exceptCompanyId: string | null): Promise<Map<string, LoginUse>> {
  const out = new Map<string, LoginUse>();
  const ids = [...new Set(loginIds)].sort();
  if (!ids.length) return out;
  const other = exceptCompanyId !== null;
  for (const r of (await c.query<{ id: string }>(`SELECT "id" FROM yosched_dir."logins" WHERE "id" = ANY($1::text[]) AND "isServerAdmin" ORDER BY "id"`, [ids])).rows) {
    out.set(r.id, "a Server Admin");
  }
  for (const r of (await c.query<{ id: string }>(
    `SELECT DISTINCT "loginId" AS id FROM yosched_dir."company_admins" WHERE "loginId" = ANY($1::text[]) AND ($2::text IS NULL OR "companyId" <> $2) ORDER BY 1`,
    [ids, exceptCompanyId])).rows) {
    if (!out.has(r.id)) out.set(r.id, other ? "an administrator of another company" : "an administrator of a company");
  }
  const schemas = await scheduleTables(c, exceptCompanyId);
  if (schemas.length) {
    const union = schemas.map((s) => `SELECT "loginId" AS id FROM "${s}"."users" WHERE "loginId" = ANY($1::text[])`).join(" UNION ");
    for (const r of (await c.query<{ id: string }>(union, [ids])).rows) {
      if (!out.has(r.id)) out.set(r.id, other ? "in a schedule of another company" : "in a schedule");
    }
  }
  return out;
}

/** The logins among these that are SHARED with the rest of the server: a Server Admin, an administrator of
 *  another company, or named by a users row in a schedule of another company (deleted schedules included).
 *  A company restore leaves a shared login exactly as it is. */
export function sharedLogins(c: Q, companyId: string, loginIds: string[]): Promise<Map<string, LoginUse>> {
  return uses(c, loginIds, companyId);
}

/** The logins among these that anything on the server uses (any company's administrators, any schedule's
 *  users rows, deleted schedules included, or a Server Admin). Recovery removes a login it made only when it
 *  is NOT in this map. */
export function referencedLogins(c: Q, loginIds: string[]): Promise<Map<string, LoginUse>> {
  return uses(c, loginIds, null);
}
