import type { Client } from "pg";
import { applyMigrationsInSchema, type ScheduleMigration } from "../directory/schedule-migrate";

// Card #613 slice 4 (review #5458): the first install of a new server. The directory's first migration lists the
// first schedule in schema public, and `prisma migrate deploy` would build public from the whole migration history,
// which stops at 20261106050000 on an empty database (an early migration seeds three shift factors whose shift types
// only the original server ever had). A new schedule never meets this: it is built by the shared runner, which drops
// those factors just before that migration. So a new server's public is built by that same runner, with Prisma's own
// checksums, and the update script's `prisma migrate deploy` then finds every migration applied. No migration file
// changes, so servers that already applied them see nothing new.
//
// Only on an empty public. A public that holds anything but this step's marker is an existing server: left alone.
// The marker is made first and dropped last, so a first install that stopped midway (a migration that failed, a
// killed process) is recognized on the next run, which starts public over: nothing but this step ever wrote there.

export const FIRST_INSTALL_MARKER = "_yosched_first_install";
const LOCK_KEY = "yosched:first-install";

export type FirstInstallResult = "built" | "rebuilt" | "not-new";

/** The relations in public (tables, views, sequences...), by name. */
async function publicRelations(client: Client): Promise<string[]> {
  const r = await client.query<{ relname: string }>(
    `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')`);
  return r.rows.map((x) => x.relname);
}

export async function firstInstall(client: Client, migrations: readonly ScheduleMigration[]): Promise<FirstInstallResult> {
  if (!migrations.length) throw new Error("no migrations to build the first schedule from");
  await client.query(`SELECT pg_advisory_lock(hashtextextended($1, 0))`, [LOCK_KEY]);
  try {
    const names = await publicRelations(client);
    const stopped = names.includes(FIRST_INSTALL_MARKER);
    if (names.length > 0 && !stopped) return "not-new";
    // Emptying public and marking it are one transaction (review #5470): a run stopped in between leaves the
    // marker and the old contents, never a public with no marker. A public that is gone altogether is made again.
    await client.query(`BEGIN`);
    try {
      if (stopped) await client.query(`DROP SCHEMA public CASCADE`);
      await client.query(`CREATE SCHEMA IF NOT EXISTS public`);
      await client.query(`CREATE TABLE public."${FIRST_INSTALL_MARKER}" ("startedAt" TIMESTAMPTZ NOT NULL DEFAULT now())`);
      await client.query(`INSERT INTO public."${FIRST_INSTALL_MARKER}" DEFAULT VALUES`);
      await client.query(`COMMIT`);
    } catch (e) {
      await client.query(`ROLLBACK`).catch(() => {});
      throw e;
    }
    await applyMigrationsInSchema(client, "public", migrations);
    await client.query(`DROP TABLE public."${FIRST_INSTALL_MARKER}"`);
    return stopped ? "rebuilt" : "built";
  } finally {
    await client.query(`RESET search_path`).catch(() => {});
    await client.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [LOCK_KEY]).catch(() => {});
  }
}
