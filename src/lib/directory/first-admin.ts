import { randomUUID } from "node:crypto";
import { Client } from "pg";
import { FIRST_RUN_LOCK_SQL } from "./provision-lock";

// Card #613 slice 4: the first Server Admin of a new server (`pnpm run server:first-admin`), without the seed's demo
// data. Only on a server with no login at all and setup not finished. In one transaction under the first-run lock
// (the one a first-run restore takes first), so a restore and this never both make the server's first sign-ins: the
// second to get the lock sees the other's logins and changes nothing. It marks setup finished, as a server file's
// first run does, so the first-run restore page closes (a login with an empty first schedule would leave it open);
// the schema's note on setupDoneAt ("written only by first-run step 1") predates this second writer.

export class FirstAdminRefused extends Error {
  constructor(message = "This server already has sign-ins (or setup is finished). Sign in, or ask a Server Admin to add you.") {
    super(message);
    this.name = "FirstAdminRefused";
  }
}

/** The email as typed (trimmed): sign-in matches it exactly, as it is stored. */
export function firstAdminEmail(raw: string): string | null {
  const v = raw.trim();
  return v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v : null;
}

export async function createFirstServerAdmin(o: { email: string; name: string; passwordHash: string }): Promise<{ id: string; email: string }> {
  const email = firstAdminEmail(o.email);
  if (!email) throw new Error("Enter a valid email address.");
  const name = o.name.trim() || "Admin";
  if (!o.passwordHash.startsWith("$2")) throw new Error("expected a bcrypt hash");
  const { poolConfigFor } = await import("./db-url");
  const { connectionString, options } = poolConfigFor("yosched_dir", 1);
  const client = new Client({ connectionString, options });
  await client.connect();
  try {
    await client.query("BEGIN");
    await client.query(FIRST_RUN_LOCK_SQL);
    const [row] = (await client.query<{ n: number; done: boolean | null }>(
      `SELECT (SELECT count(*)::int FROM yosched_dir."logins") AS n,
              (SELECT "setupDoneAt" IS NOT NULL FROM yosched_dir."server_settings" WHERE "id" = 'default') AS done`)).rows;
    if (row.n > 0 || row.done === true) throw new FirstAdminRefused();
    const id = "l" + randomUUID().replace(/-/g, "").slice(0, 24);
    await client.query(
      `INSERT INTO yosched_dir."logins" ("id", "email", "name", "passwordHash", "isServerAdmin", "mustChangePassword", "updatedAt")
       VALUES ($1, $2, $3, $4, true, true, now())`, [id, email, name, o.passwordHash]);
    await client.query(
      `INSERT INTO yosched_dir."server_settings" ("id", "setupDoneAt", "updatedAt") VALUES ('default', now(), now())
       ON CONFLICT ("id") DO UPDATE SET "setupDoneAt" = now(), "updatedAt" = now()`);
    await client.query("COMMIT");
    return { id, email };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  } finally {
    await client.end().catch(() => {});
  }
}
