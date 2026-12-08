// Card #612 S3b, moved here by card #753 slice C: how a new schedule's schema is built from the migrations.
// Provisioning passes this build's bundled migrations (schedule-migrations.generated.ts); the deploy tool's
// move of the first schedule runs BEFORE `pnpm build` writes that file, so it reads the same migrations from
// prisma/migrations on disk (loadMigrationsFromDisk, which matches scripts/gen-schedule-migrations.mjs).
// This module never imports the generated file (lesson: a deploy tool must run on a cold checkout).
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { Client } from "pg";
import { assertSchemaName } from "./db-url";

export type ScheduleMigration = { name: string; checksum: string; sql: string };

/** Prisma's own migrations table, exactly as `prisma migrate deploy` creates it. */
export const PRISMA_MIGRATIONS_DDL = `CREATE TABLE IF NOT EXISTS "_prisma_migrations" (
  "id" VARCHAR(36) PRIMARY KEY NOT NULL,
  "checksum" VARCHAR(64) NOT NULL,
  "finished_at" TIMESTAMPTZ,
  "migration_name" VARCHAR(255) NOT NULL,
  "logs" TEXT,
  "rolled_back_at" TIMESTAMPTZ,
  "started_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
  "applied_steps_count" INTEGER NOT NULL DEFAULT 0
)`;

/** This migration refuses shift factors whose code names no shift type. An empty schedule has no shift
 *  types, so the three default shift factors an earlier migration seeded are removed just before it,
 *  under the same condition it checks. Only on a new, empty schema: the first schedule's history in
 *  public is untouched (the move copies its rows in afterwards, replacing these tables' contents). */
export const SHIFT_FACTOR_CHECK = "20261106050000_equity_factors_shift_type_id";
export const DROP_ORPHAN_SHIFT_FACTORS = `DELETE FROM "equity_factors" ef WHERE ef."factorType" = 'shift'
  AND NOT EXISTS (SELECT 1 FROM "shift_types" st WHERE st.code = ef."shiftCode")`;

/** A new schedule's schema name: s_<id>, never the first schedule's old public or the directory's. */
export function assertNewScheduleSchema(schema: string): string {
  if (schema === "public" || schema === "yosched_dir" || !schema.startsWith("s_")) {
    throw new Error(`Not a new schedule's schema: ${JSON.stringify(schema)}`);
  }
  return assertSchemaName(schema);
}

/** The migrations in a prisma/migrations folder, as the build bundles them: name order, the sha256 of
 *  migration.sql (Prisma's checksum, so a later `prisma migrate deploy` sees each one applied). */
export function loadMigrationsFromDisk(dir: string): ScheduleMigration[] {
  const list = readdirSync(dir).filter((n) => /^\d{14}_/.test(n)).sort().map((name) => {
    const sql = readFileSync(path.join(dir, name, "migration.sql"), "utf8");
    return { name, checksum: createHash("sha256").update(sql).digest("hex"), sql };
  });
  if (!list.length) throw new Error(`No migrations in ${dir}`);
  return list;
}

/** Apply every migration to `schema` (which must exist and be empty) on a client of its own. Each file is
 *  sent as ONE simple query, as Prisma does: an implicit transaction, unless the file holds its own
 *  BEGIN/COMMIT. The search_path names only the new schema, so unqualified names reach nothing else; it
 *  is left set (the caller resets it). */
export async function applyScheduleMigrations(client: Client, schema: string, migrations: readonly ScheduleMigration[]): Promise<void> {
  assertNewScheduleSchema(schema);
  await applyMigrationsInSchema(client, schema, migrations);
}

/** The loop itself, for a new schedule's schema or (card #613 slice 4) a new server's empty public
 *  (src/lib/deploy/first-install.ts, which checks that public is empty first). */
export async function applyMigrationsInSchema(client: Client, schema: string, migrations: readonly ScheduleMigration[]): Promise<void> {
  if (schema !== "public") assertNewScheduleSchema(schema);
  await client.query(`SET search_path TO "${schema}"`);
  await client.query(PRISMA_MIGRATIONS_DDL);
  for (const m of migrations) {
    if (m.name === SHIFT_FACTOR_CHECK) await client.query(DROP_ORPHAN_SHIFT_FACTORS);
    const id = randomUUID();
    await client.query(`INSERT INTO "_prisma_migrations" ("id", "checksum", "migration_name", "started_at", "applied_steps_count") VALUES ($1, $2, $3, now(), 0)`, [id, m.checksum, m.name]);
    await client.query(m.sql);
    await client.query(`UPDATE "_prisma_migrations" SET "finished_at" = now(), "applied_steps_count" = 1 WHERE "id" = $1`, [id]);
  }
}
