// Card #612: a private, throwaway Postgres for the multi-schedule tests (embedded server in a
// temp folder, on a free port; never the live database). Builds the directory from its real
// migrations, and each schedule schema from schema.prisma plus the migrations whose SQL is
// written to be re-runnable (their triggers and data copies are what the tests exercise).

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import EmbeddedPostgres from "embedded-postgres";
import type { Client } from "pg";

const ROOT = path.resolve(__dirname, "../../..");
/** Schedule migrations replayed on top of the schema.prisma build (each one re-runnable). */
const RERUN_MIGRATIONS = ["20261225000000_logins_612", "20261226000000_server_settings_612", "20261227000000_retire_mirrors_753"];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => { const a = srv.address(); srv.close(() => resolve(typeof a === "object" && a ? a.port : 0)); });
  });
}

export type TestPg = {
  admin: Client;
  /** The private server's connection string (no schema parameter). */
  url: string;
  /** A new, unconnected client on the private server. */
  newClient(): Client;
  /** Run SQL with search_path set to one schema. */
  inSchema(schema: string, sql: string, params?: unknown[]): Promise<import("pg").QueryResult>;
  /** Copies of the database as it is now, on the same private server, for work that can run side by side.
   *  Returns their connection strings. `admin` reconnects: a database is copied with nobody in it, so any
   *  client a test opened itself must be closed first. */
  copies(n: number): Promise<string[]>;
  stop(): Promise<void>;
  /** Card #785: the server's data folder (yosched-pg-<owner pid>-XXXXXX), removed by stop(). */
  dataDir: string;
};

/** Card #753: build an older database: only the directory migrations named before `dirBefore`, and only the
 *  schedule migrations named before `scheduleBefore` (a test then applies the rest itself, in deploy order). */
export type HarnessBounds = { dirBefore?: string; scheduleBefore?: string };

/** `schemas`: schedule schemas to build; `migrated`: those that get the build's migration row. */
export async function startTestPg(schemas: string[], migrated: string[] = schemas, beforeSchedules?: (admin: Client, schema: string) => Promise<void>, bounds: HarnessBounds = {}): Promise<TestPg> {
  // Card #785: the folder names the process that owns it, so the sweep at the start of a vitest run can tell a dead
  // run's leftovers from a live run's. A throwaway database skips disk syncing, so a busy disk cannot stall the tests.
  const dataDir = mkdtempSync(path.join(tmpdir(), `yosched-pg-${process.pid}-`));
  const port = await freePort();
  const pg = new EmbeddedPostgres({
    databaseDir: dataDir, port, user: "t612", password: "t612", persistent: false, onLog: () => {}, onError: () => {},
    initdbFlags: ["--no-sync"],
    postgresFlags: ["-c", "fsync=off", "-c", "synchronous_commit=off", "-c", "full_page_writes=off"],
  });
  await pg.initialise();
  await pg.start();
  await pg.createDatabase("ys");
  const savedUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = `postgresql://t612:t612@127.0.0.1:${port}/ys`;

  const env = { ...process.env };
  delete env.DATABASE_URL;
  const tablesSql = execFileSync("npx", ["prisma", "migrate", "diff", "--from-empty", "--to-schema", "prisma/schema.prisma", "--script"], { cwd: ROOT, env, encoding: "utf8" })
    .replace(/^CREATE SCHEMA IF NOT EXISTS "public";$/m, "");
  const { REQUIRED_MIGRATION } = await import("@/lib/schema-version");

  let admin = pg.getPgClient("ys");
  await admin.connect();
  await admin.query(`CREATE SCHEMA yosched_dir; SET search_path = yosched_dir;`);
  const dirMigrations = path.join(ROOT, "prisma/dir/migrations");
  for (const d of readdirSync(dirMigrations).filter((n) => /^\d{14}_/.test(n) && (!bounds.dirBefore || n < bounds.dirBefore)).sort()) {
    await admin.query(readFileSync(path.join(dirMigrations, d, "migration.sql"), "utf8"));
  }
  for (const s of schemas) {
    await admin.query(`CREATE SCHEMA IF NOT EXISTS ${s}; SET search_path = ${s};`);
    await admin.query(tablesSql);
    await admin.query(`CREATE TABLE "_prisma_migrations" ("id" text PRIMARY KEY, "checksum" text NOT NULL, "finished_at" timestamptz, "migration_name" text NOT NULL, "logs" text, "rolled_back_at" timestamptz, "started_at" timestamptz NOT NULL DEFAULT now(), "applied_steps_count" int NOT NULL DEFAULT 0)`);
    if (beforeSchedules) await beforeSchedules(admin, s);
    for (const mig of RERUN_MIGRATIONS.filter((m) => (!bounds.scheduleBefore || m < bounds.scheduleBefore) && existsSync(path.join(ROOT, "prisma/migrations", m)))) await admin.query(readFileSync(path.join(ROOT, "prisma/migrations", mig, "migration.sql"), "utf8"));
    if (migrated.includes(s)) await admin.query(`INSERT INTO "_prisma_migrations" ("id","checksum","finished_at","migration_name") VALUES ('m1','x',now(),$1)`, [REQUIRED_MIGRATION]);
  }
  await admin.query(`SET search_path = public`);

  const url = `postgresql://t612:t612@127.0.0.1:${port}/ys`;
  return {
    get admin() { return admin; },
    url,
    dataDir,
    newClient: () => pg.getPgClient("ys"),
    async inSchema(schema, sql, params = []) {
      await admin.query(`SET search_path = ${schema}`);
      try { return await admin.query(sql, params); } finally { await admin.query(`SET search_path = public`); }
    },
    async copies(n) {
      await admin.end();
      const maintenance = pg.getPgClient("postgres");
      await maintenance.connect();
      const names = Array.from({ length: n }, (_, i) => `ys_${i + 1}`);
      try {
        for (const name of names) await maintenance.query(`CREATE DATABASE ${name} TEMPLATE ys`);
      } finally {
        await maintenance.end();
        admin = pg.getPgClient("ys");
        await admin.connect();
      }
      return names.map((name) => `postgresql://t612:t612@127.0.0.1:${port}/${name}`);
    },
    async stop() {
      await admin.end().catch(() => {});
      await pg.stop();
      if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl;
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}
