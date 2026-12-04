import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { startTestPg, type TestPg } from "./pg-harness";
import { SCHEDULE_MIGRATIONS } from "@/lib/directory/schedule-migrations.generated";
import { applyScheduleMigrations, grantManualView } from "@/lib/directory/provision";
import type { Db } from "@/lib/backup/engine";

// Card #612 S3b: a new schedule's schema is built from the RUNNING build's own migrations (bundled
// in a generated module, never read from disk at run time), on a REAL Postgres (a private embedded
// server; never the live database). The result must be what `prisma migrate deploy` would leave.

const ROOT = path.resolve(__dirname, "../../..");
const MIGRATIONS = path.join(ROOT, "prisma/migrations");
const S = "s_cnew00000000000000000000";
let pg: TestPg;
const q = (sql: string, p: unknown[] = []) => pg.admin.query(sql, p);

/** Row hashes of every table outside the new schema. */
async function outside(): Promise<Record<string, string>> {
  const t = await q(`SELECT n.nspname s, c.relname t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname IN ('public', 'yosched_dir')`);
  const out: Record<string, string> = {};
  for (const { s, t: name } of t.rows) {
    out[`${s}.${name}`] = (await q(`SELECT md5(coalesce(string_agg(x::text, '|' ORDER BY x::text), '')) h FROM "${s}"."${name}" x`)).rows[0].h;
  }
  return out;
}
// The harness builds the first schedule from schema.prisma, which can't say a list column is NOT NULL;
// the migrations make twelve of them NOT NULL (staging's first schedule has exactly those as NOT NULL,
// checked read-only on 2026-12-04). So for list columns only, the NOT NULL flag isn't compared.
const columns = async (schema: string) => (await q(`SELECT c.relname || '.' || a.attname || ':' || format_type(a.atttypid, a.atttypmod)
    || ':' || CASE WHEN t.typcategory = 'A' THEN 'list' ELSE a.attnotnull::text END x
  FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_type t ON t.oid = a.atttypid
  WHERE n.nspname = $1 AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped AND c.relname <> '_prisma_migrations'`, [schema])).rows.map((r) => r.x).sort();

beforeAll(async () => { pg = await startTestPg(["public"]); }, 180_000);
afterAll(async () => { await pg?.stop(); }, 60_000);

describe("card #612 S3b: the bundled migrations", () => {
  it("equal prisma/migrations exactly (a new migration without regenerating is red)", () => {
    const disk = readdirSync(MIGRATIONS).filter((n) => /^\d{14}_/.test(n)).sort().map((name) => {
      const sql = readFileSync(path.join(MIGRATIONS, name, "migration.sql"), "utf8");
      return { name, checksum: createHash("sha256").update(sql).digest("hex"), sql };
    });
    expect(SCHEDULE_MIGRATIONS.map((m) => m.name)).toEqual(disk.map((m) => m.name));
    expect(SCHEDULE_MIGRATIONS).toEqual(disk);
  });
});

describe("card #612 S3b: building a new schedule's schema", () => {
  let before: Record<string, string>;
  beforeAll(async () => {
    before = await outside();
    await q(`CREATE SCHEMA ${S}`);
    const c = pg.newClient();
    await c.connect();
    try { await applyScheduleMigrations(c, S); } finally { await c.end(); }
  }, 120_000);

  it("applies every migration, including the three with their own BEGIN/COMMIT", async () => {
    const rows = (await q(`SELECT migration_name, checksum, finished_at, applied_steps_count, logs, rolled_back_at
      FROM ${S}."_prisma_migrations" ORDER BY migration_name`)).rows;
    expect(rows.map((r) => r.migration_name)).toEqual(SCHEDULE_MIGRATIONS.map((m) => m.name));
    for (const [i, r] of rows.entries()) {
      expect(r.checksum).toBe(SCHEDULE_MIGRATIONS[i].checksum);
      expect(r.finished_at).not.toBeNull();
      expect(r.applied_steps_count).toBe(1);
      expect(r.logs).toBeNull();
      expect(r.rolled_back_at).toBeNull();
    }
    for (const own of ["20261125000000", "20261126000000", "20261127000000"]) {
      expect(rows.some((r) => r.migration_name.startsWith(own))).toBe(true);
    }
  });

  it("has Prisma's own migrations table shape", async () => {
    const cols = (await q(`SELECT column_name, data_type, character_maximum_length, is_nullable, column_default
      FROM information_schema.columns WHERE table_schema = $1 AND table_name = '_prisma_migrations' ORDER BY ordinal_position`, [S])).rows;
    expect(cols.map((c) => [c.column_name, c.data_type, c.character_maximum_length, c.is_nullable])).toEqual([
      ["id", "character varying", 36, "NO"],
      ["checksum", "character varying", 64, "NO"],
      ["finished_at", "timestamp with time zone", null, "YES"],
      ["migration_name", "character varying", 255, "NO"],
      ["logs", "text", null, "YES"],
      ["rolled_back_at", "timestamp with time zone", null, "YES"],
      ["started_at", "timestamp with time zone", null, "NO"],
      ["applied_steps_count", "integer", null, "NO"],
    ]);
  });

  it("has the same tables and columns as the first schedule", async () => {
    const [n, p] = [await columns(S), await columns("public")];
    expect({ onlyNew: n.filter((x) => !p.includes(x)), onlyFirst: p.filter((x) => !n.includes(x)) }).toEqual({ onlyNew: [], onlyFirst: [] });
  });

  it("changes nothing outside the new schema", async () => {
    expect(await outside()).toEqual(before);
  });

  it("drops only the default shift factors that match no shift type (an empty schedule has none)", async () => {
    const f = (await q(`SELECT "factorType", "shiftTypeId" FROM ${S}.equity_factors ORDER BY "factorType"`)).rows;
    expect(f.filter((r) => r.factorType === "shift")).toEqual([]);
    expect(f.length).toBeGreaterThan(0);
  });

  it("leaves nothing for `prisma migrate deploy` to do", () => {
    const env = { ...process.env, DATABASE_URL: `${pg.url}?schema=${S}` };
    const out = execFileSync("npx", ["prisma", "migrate", "deploy"], { cwd: ROOT, env, encoding: "utf8" });
    expect(out).toMatch(/No pending migrations to apply/);
    const status = execFileSync("npx", ["prisma", "migrate", "status"], { cwd: ROOT, env, encoding: "utf8" });
    expect(status).toMatch(/Database schema is up to date/);
    expect(status).not.toMatch(/modified|failed/i);
  }, 120_000);

  it("grants the manual to the default groups of level 1 and up, once", async () => {
    const db = (): Db => ({
      query: async <T,>(sql: string, ...p: unknown[]) => (await pg.inSchema(S, sql, p)).rows as T[],
      exec: async (sql: string, ...p: unknown[]) => (await pg.inSchema(S, sql, p)).rowCount ?? 0,
    });
    expect(await grantManualView(db())).toBe(3);
    expect(await grantManualView(db())).toBe(0);
    const g = (await q(`SELECT name, 'manual:view' = ANY(permissions) has FROM ${S}.groups ORDER BY name`)).rows;
    expect(g).toEqual([
      { name: "Admin", has: true }, { name: "Scheduler", has: true }, { name: "Staff", has: false }, { name: "Super User", has: true },
    ]);
  });

  it("refuses the first schedule, the directory and a malformed name", async () => {
    const c = pg.newClient();
    await c.connect();
    try {
      for (const bad of ["public", "yosched_dir", "s_X", "s_a; DROP SCHEMA public", ""]) {
        await expect(applyScheduleMigrations(c, bad)).rejects.toThrow(/schema/i);
      }
    } finally { await c.end(); }
  });
});
