// Card #612: one database, one Postgres schema per schedule plus the directory's own schema.
// Every pool is pinned to exactly one schema through its search_path, so raw SQL can only
// reach that schema's tables (unqualified names), never another schedule's.

/** A schedule's schema name: "public" (the first schedule) or s_<id>. The directory enforces
 *  the same rule with a CHECK, and this check runs again before the name reaches SQL. */
export const SCHEMA_NAME_RE = /^(public|s_[a-z0-9]{1,40}|yosched_dir)$/;

export function assertSchemaName(name: string): string {
  if (!SCHEMA_NAME_RE.test(name)) throw new Error(`Not a schedule schema name: ${JSON.stringify(name)}`);
  return name;
}

/** pg.Pool config for one schema: the connection string without any search_path override of
 *  its own (pg lets URL parameters win over the config object), plus ours. */
export function poolConfigFor(schemaName: string, max = 10): { connectionString: string; options: string; max: number } {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set");
  const url = new URL(raw);
  url.searchParams.delete("options");
  url.searchParams.delete("schema");
  return { connectionString: url.toString(), options: `-c search_path=${assertSchemaName(schemaName)}`, max };
}
