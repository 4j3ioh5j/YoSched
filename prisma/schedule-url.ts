// Card #762 (card #753 slice C): the seed and the one-off scripts reach a schedule through the directory,
// never bare public: the first schedule's data moves out of public (C2), and a script that wrote public
// after that would change an unused copy. The schedule's schema is read from the directory BEFORE the
// script makes its client (these scripts build it at load time, so the read is synchronous: a short child
// process), and only a ready, not deleted schedule is accepted; otherwise the script stops before it
// touches anything. The pool is pinned to that schema (search_path) and so is Prisma (the adapter's schema,
// which Prisma writes into every statement).
//
// The schedule: SEED_SCHEDULE_ID, or the first schedule. The connection string is never printed.
import { execFileSync } from "node:child_process";
import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { FIRST_SCHEDULE_ID } from "../src/lib/directory/first-schedule";
import { assertSchemaName, poolConfigFor } from "../src/lib/directory/db-url";

export const SCHEDULE_SQL = `SELECT "schemaName" FROM yosched_dir."schedules" WHERE "id" = $1 AND "status" = 'ready' AND "deletedAt" IS NULL`;

/** Runs in the child: one query, the schema name (or "") on stdout. */
const LOOKUP_JS = `
const pg = require(process.argv[1]);
const c = new pg.Client({ connectionString: process.env.YOSCHED_LOOKUP_URL });
c.connect()
  .then(() => c.query(process.argv[3], [process.argv[2]]))
  .then((r) => { process.stdout.write(r.rows[0] ? String(r.rows[0].schemaName) : ""); return c.end(); })
  .catch((e) => { process.stderr.write(String(e && e.message || e)); process.exit(1); });
`;

export function scriptScheduleId(): string {
  return process.env.SEED_SCHEDULE_ID?.trim() || FIRST_SCHEDULE_ID;
}

/** The schedule's schema as the directory lists it, read now. Throws (the script stops) when the
 *  schedule isn't ready, or the directory can't be read. */
export function scheduleSchema(id: string = scriptScheduleId()): string {
  const raw = process.env.DATABASE_URL;
  if (!raw) throw new Error("DATABASE_URL is not set");
  const url = new URL(raw);
  url.searchParams.delete("schema");
  url.searchParams.delete("options");
  let out: string;
  try {
    out = execFileSync(process.execPath, ["-e", LOOKUP_JS, require.resolve("pg"), id, SCHEDULE_SQL], {
      env: { ...process.env, YOSCHED_LOOKUP_URL: url.toString() }, encoding: "utf8", timeout: 60_000, stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (e) {
    const err = (e as { stderr?: string }).stderr?.trim();
    throw new Error(`Couldn't read the schedule ${id} from the directory${err ? `: ${err}` : ""}`);
  }
  if (!out) throw new Error(`The schedule ${id} isn't ready (or doesn't exist), so this script changes nothing. Name a ready schedule with SEED_SCHEDULE_ID.`);
  return assertSchemaName(out);
}

const schemas = new WeakMap<pg.Pool, string>();

/** A pool pinned to the schedule's schema (search_path), as the app's own pools are. */
export function schedulePool(id: string = scriptScheduleId()): pg.Pool {
  const schema = scheduleSchema(id);
  const pool = new pg.Pool(poolConfigFor(schema, 5));
  schemas.set(pool, schema);
  return pool;
}

/** The Prisma adapter for a schedulePool: Prisma names the same schema in every statement. */
export function scheduleAdapter(pool: pg.Pool): PrismaPg {
  const schema = schemas.get(pool);
  if (!schema) throw new Error("scheduleAdapter needs a pool made by schedulePool");
  return new PrismaPg(pool, { schema });
}
