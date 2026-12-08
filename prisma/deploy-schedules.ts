// Card #612 S3a (B11): deploy steps over the directory. Usage (deploy.sh):
//   tsx prisma/deploy-schedules.ts check              refuse unless the first schedule is ready (S3b: any number)
//   tsx prisma/deploy-schedules.ts migrate-others     under the provisioning lock: prisma migrate deploy and
//                                                     the manual grant for each ready schedule other than public
//   tsx prisma/deploy-schedules.ts move-first         card #753 slice C: move the first schedule out of public
//                                                     (exit 0 done or already done; 10 not moved, nothing changed;
//                                                     11 moved, but some backup files are still in the old folder;
//                                                     12 couldn't tell: the commit's answer was lost)
//   tsx prisma/deploy-schedules.ts first-storage      card #753 slice C2: where the first schedule's data is, as
//                                                     one line first-storage=public|moved|other (deploy.sh
//                                                     reads it after a move that ended with another code)
//   tsx prisma/deploy-schedules.ts first-install      card #613 slice 4: on a new server's empty database, build the
//                                                     first schedule (public) from this checkout's migrations, as a
//                                                     new schedule is built; anywhere else, nothing
// The database address comes from .env and is never printed.
import "dotenv/config";
import { execFileSync } from "node:child_process";
import pg from "pg";
import { readySchemasForDeploy, migrateOthersForDeploy, refuseReservedCompanyAddresses, DeployRefusedError } from "../src/lib/deploy/schedules-deploy";
import { firstStorageWord, moveExitCode, moveFirstSchedule, MOVE_EXIT, rereadFirstStorage } from "../src/lib/deploy/move-first-schedule";
import { backupRoot } from "../src/lib/backup/root";
import { loadMigrationsFromDisk } from "../src/lib/directory/schedule-migrate";
import { firstInstall } from "../src/lib/deploy/first-install";
import path from "node:path";
import type { Db } from "../src/lib/backup/engine";

async function main() {
  const cmd = process.argv[2];
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const client = new pg.Client({ connectionString: url });
  // A connection lost mid-move reaches the query that was running; without a listener pg's own 'error' event
  // would end the process before the move's exit code is set.
  client.on("error", (e) => { console.error(`--- the database connection failed: ${e.message}`); });
  await client.connect();
  const db: Db = {
    query: async <T,>(sql: string, ...p: unknown[]) => (await client.query(sql, p)).rows as T[],
    exec: async (sql: string, ...p: unknown[]) => (await client.query(sql, p)).rowCount ?? 0,
  };
  try {
    if (cmd === "check") {
      await refuseReservedCompanyAddresses(db); // card #613
      const s = await readySchemasForDeploy(db);
      console.log(`    ready schedules: ${s.length} (${s.join(", ")})`);
    } else if (cmd === "migrate-others") {
      const done = await migrateOthersForDeploy(client, (schema) => migrateSchema(url, schema));
      console.log(`    other ready schedules migrated: ${done.length}`);
    } else if (cmd === "move-first") {
      process.exitCode = await moveFirst(client, url);
    } else if (cmd === "first-install") {
      // Before the build (it bundles the migrations): read from disk, as the move does.
      const migrations = loadMigrationsFromDisk(path.join(__dirname, "migrations"));
      const r = await firstInstall(client, migrations);
      if (r === "not-new") console.log("    not a new database: nothing to do");
      else console.log(`    ${r === "rebuilt" ? "an earlier first install stopped midway, so it started over: " : ""}the first schedule's tables were made from ${migrations.length} migrations`);
    } else if (cmd === "first-storage") {
      // On its own connection, after any transaction that holds the row (rereadFirstStorage).
      const s = await rereadFirstStorage(() => freshClient(url));
      console.log(`first-storage=${firstStorageWord(s)}`);
    } else {
      throw new Error(`unknown command: ${cmd ?? "(none)"}`);
    }
  } finally {
    await client.end();
  }
}

function migrateSchema(url: string, schema: string): void {
  const u = new URL(url);
  u.searchParams.set("schema", schema);
  console.log(`--- prisma migrate (schedule schema ${schema})`);
  execFileSync("npx", ["prisma", "migrate", "deploy"], { stdio: "inherit", env: { ...process.env, DATABASE_URL: u.toString() } });
}

/** A new connection (rereadFirstStorage closes it). */
async function freshClient(url: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 15_000 });
  c.on("error", () => {}); // a failure reaches the query, which reports it
  await c.connect();
  return c;
}

/** Card #753 slice C: the move, and the exit code deploy.sh reads. */
async function moveFirst(client: pg.Client, url: string): Promise<number> {
  // The first schedule's storage read on a new connection (the move's own may be the one that failed).
  const reread = () => rereadFirstStorage(() => freshClient(url));
  try {
    // The new area is built as provisioning builds one, from this checkout's migrations (read from disk:
    // this runs before the build bundles them).
    const migrations = loadMigrationsFromDisk(path.join(__dirname, "migrations"));
    const r = await moveFirstSchedule(client, { migrations, backupRoot: backupRoot(), reread });
    console.log(r.moved ? `    the first schedule moved to its own storage area (${r.filesMoved} backup file(s) moved to its folder)`
      : `    the first schedule is already in its own storage area${r.filesMoved ? ` (${r.filesMoved} backup file(s) moved to its folder)` : ""}`);
    if (r.filesLeft.length) { console.error(`ABORT: ${r.filesLeft.length} backup file(s) are still in the old folder`); return MOVE_EXIT.filesLeft; }
    return MOVE_EXIT.done;
  } catch (e) {
    console.error(`ABORT: ${e instanceof Error ? e.message : String(e)}`);
    // Anything the move didn't classify: which side of the commit point it was, from the row read again.
    return moveExitCode(e, reread);
  }
}

main().catch((e) => {
  console.error(e instanceof DeployRefusedError ? `ABORT: ${e.message}` : `ABORT: ${e instanceof Error ? e.message : String(e)}`);
  // move-first: a failure before the move started (no address, no connection) changed nothing: 10. One
  // after it (closing the connection) keeps the move's own code.
  process.exit(process.argv[2] === "move-first" ? (typeof process.exitCode === "number" ? process.exitCode : MOVE_EXIT.notMoved) : 1);
});
