import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { readFileSync, existsSync } from "node:fs";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";

// Card #1039 on a REAL Postgres (a private embedded server; never the live database): the timeline counts decisions
// by grouping merge_pending_cells on decisionRunId (in the listed runs) and date (in the month), and Undo looks a
// run's decided cells up by decisionRunId. Without an index on decisionRunId both scan every pending cell the
// schedule ever staged. The index (decisionRunId, date) serves both; this checks the planner uses it on a filled
// table, and that the migration itself creates it.

const INDEX = "merge_pending_cells_decisionRunId_date_idx";
const MIGRATION = "20270107000000_merge_cells_decision_run_index_1039";
const ROOT = path.resolve(__dirname, "../../..");

let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

/** The planner's plan for `sql` (JSON, as text) on the analyzed table. */
async function plan(sql: string, params: unknown[]): Promise<string> {
  const r = await q(`EXPLAIN (FORMAT JSON) ${sql}`, params);
  return JSON.stringify(r.rows[0]["QUERY PLAN"]);
}

beforeAll(async () => {
  pg = await startTestPg(["public"]);
  await q(`SET search_path = public`);
  await q(`INSERT INTO merge_files (id, name, "updatedAt") VALUES ('mf', 'Shared', now())`);
  // Two imports of 20,000 cells each over 2025-2027: 1 in 4 decided, spread over 500 decision runs.
  for (const imp of ["i1", "i2"]) {
    await q(`INSERT INTO merge_imports (id, "fileId", "fileName", "fileHash", "importKey", "rangeStart", "rangeEnd", "userName", generation, "stageKey")
      VALUES ($1, 'mf', 'Shared.xlsx', 'h', 'k', '2025-01-01', '2027-12-31', 'The owner', 1, $1)`, [imp]);
    await q(`INSERT INTO merge_pending_cells (id, "importId", "staffId", date, class, proposal, "proposalKey", "baselineKnown", "dedIds", status, revision, "decisionRunId")
      SELECT $1 || '-' || g, $1, 's' || (g % 40), DATE '2025-01-01' + (g / 40), 'change', '{}'::jsonb, 'p', false, ARRAY[]::text[],
             CASE WHEN g % 4 = 0 THEN 'accepted' ELSE 'pending' END, 'r',
             CASE WHEN g % 4 = 0 THEN 'run-' || (g % 500) ELSE NULL END
      FROM generate_series(1, 20000) g`, [imp]);
  }
  await q(`ANALYZE merge_pending_cells`);
}, 180_000);
afterAll(async () => {
  await pg?.stop();
}, 60_000);

describe("merge_pending_cells index on (decisionRunId, date) (card #1039)", () => {
  it("exists in a schedule schema", async () => {
    const r = await q(`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [INDEX]);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].indexdef).toMatch(/\("decisionRunId", date\)/);
  });

  it("serves the timeline's decision counts (runs listed, one month) without scanning every cell", async () => {
    const p = await plan(`SELECT "decisionRunId", status, count(*) FROM merge_pending_cells
      WHERE "decisionRunId" = ANY($1::text[]) AND date >= $2::date AND date < $3::date GROUP BY "decisionRunId", status`,
    [["run-4", "run-8", "run-12"], "2025-06-01", "2025-07-01"]);
    expect(p).toContain(INDEX);
    expect(p).not.toContain(`"Seq Scan"`);
  });

  it("serves Undo's lookup of one run's decided cells", async () => {
    const p = await plan(`SELECT date FROM merge_pending_cells WHERE "decisionRunId" = $1`, ["run-4"]);
    expect(p).toContain(INDEX);
    expect(p).not.toContain(`"Seq Scan"`);
  });

  it("is created by the migration on a schema that lacks it", async () => {
    const file = path.join(ROOT, "prisma/migrations", MIGRATION, "migration.sql");
    expect(existsSync(file)).toBe(true);
    await q(`DROP INDEX IF EXISTS public."${INDEX}"`);
    await q(readFileSync(file, "utf8"));
    const r = await q(`SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = $1`, [INDEX]);
    expect(r.rows).toHaveLength(1);
  });
});
