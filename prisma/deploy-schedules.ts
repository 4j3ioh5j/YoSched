// Card #612 S3a (B11): deploy steps over the directory. Usage (deploy.sh):
//   tsx prisma/deploy-schedules.ts check              refuse unless exactly one ready schedule
//   tsx prisma/deploy-schedules.ts migrate-others     prisma migrate deploy for each ready schedule
//                                                     other than public (none in this release)
//   tsx prisma/deploy-schedules.ts reconcile-security server security settings (see the module)
// The database address comes from .env and is never printed.
import "dotenv/config";
import { execFileSync } from "node:child_process";
import pg from "pg";
import { readySchemasForDeploy, otherSchemas, reconcileSecurityForDeploy, DeployRefusedError } from "../src/lib/deploy/schedules-deploy";
import type { Db } from "../src/lib/backup/engine";

async function main() {
  const cmd = process.argv[2];
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const db: Db = {
    query: async <T,>(sql: string, ...p: unknown[]) => (await client.query(sql, p)).rows as T[],
    exec: async (sql: string, ...p: unknown[]) => (await client.query(sql, p)).rowCount ?? 0,
  };
  try {
    if (cmd === "check") {
      const s = await readySchemasForDeploy(db);
      console.log(`    ready schedules: ${s.length} (${s.join(", ")})`);
    } else if (cmd === "migrate-others") {
      for (const schema of otherSchemas(await readySchemasForDeploy(db))) {
        const u = new URL(url);
        u.searchParams.set("schema", schema);
        console.log(`--- prisma migrate (schedule schema ${schema})`);
        execFileSync("npx", ["prisma", "migrate", "deploy"], { stdio: "inherit", env: { ...process.env, DATABASE_URL: u.toString() } });
      }
    } else if (cmd === "reconcile-security") {
      await client.query("BEGIN");
      await reconcileSecurityForDeploy(db);
      await client.query("COMMIT");
      console.log("    server security settings reconciled");
    } else {
      throw new Error(`unknown command: ${cmd ?? "(none)"}`);
    }
  } finally {
    await client.end();
  }
}

main().catch((e) => {
  console.error(e instanceof DeployRefusedError ? `ABORT: ${e.message}` : `ABORT: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(1);
});
