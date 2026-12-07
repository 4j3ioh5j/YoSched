// Card #686: a server administrator rebuilds, from a logins backup (format 5 or 6), the companies and
// schedules it names that this server doesn't have: the same ids, names and addresses (the retired
// ones stay reserved for them), each schedule empty with the administrator in its Admin group, ready
// for that schedule's own backup to be restored into it. Card #719: deleted ones (format 6) come back deleted.
// Card #719 slice 2b: erased ones (format 7) come back as tombstones (rows that only keep their addresses
// reserved; no storage area), in Tx1 with their companies; one erased on this server is skipped and said so.
//
// One run at a time (the provisioning lock, held by ONE connection for the whole run: the session
// lock survives COMMIT, so the run never waits on itself):
//   Tx1  the first-run guard (the first schedule's tables, ACCESS SHARE), then ROW EXCLUSIVE on the
//        directory's schedules, companies, schedule_addresses and company_addresses, then the actor's
//        login (KEY SHARE) with the session and server-administrator recheck. It inserts the missing
//        companies (active) and schedules ('rebuilding') with their free retired addresses and the
//        recreated companies' administrators, and skips (and counts) what this server holds: an
//        address, a company that isn't active, a storage area s_<id> that already exists (never dropped).
//   Then, per schedule (id order), its storage area and the ready flip (the flip rechecks the session,
//   the server-administrator role and first-run setup). A failure keeps the row and its addresses
//   ('rebuilding': the startup cleanup leaves it) and stops the run; Resume finishes it, Discard removes it.

import { restoreCompanyBackupPart } from "@/lib/backup/company-backup-part";
import { isRunAuthority, type RunAuthority } from "@/lib/backup/run-authority";
import type { Client } from "pg";
import type { DirectoryPayload } from "@/lib/backup/directory";
import { assertAddressInvariant, insertTombstones, validateDirectoryMeta } from "@/lib/backup/directory-meta";
import { BackupFileError } from "@/lib/backup/format";
import type { Db } from "@/lib/backup/engine";
import { isUniqueViolation } from "./db-errors";
import type { ActorClaims } from "./dir-write";
import {
  assertFirstRunClosed, assertNewScheduleSchema, buildScheduleSchema, lockProvisioning,
  provisioningClient, readyFlip, recheckServerAdmin, unlockProvisioning, PROVISION_TIMEOUT_MS, FIRST_RUN_LOCK_SQL,
} from "./provision";
import { listSchedules } from "./schedules";

/** The schedule is not one a rebuild left unfinished (it is ready, gone, or being made). */
export class NotRebuildingError extends Error {
  constructor() { super("This schedule isn't waiting to be rebuilt. Reload the page."); this.name = "NotRebuildingError"; }
}

export type RebuildHooks = {
  /** After a schedule's storage area is migrated, before its ready flip (tests inject failures here). */
  beforeFlip?: (client: Client, schema: string, id: string) => Promise<void>;
};

export type RebuildSkip = { kind: "company" | "schedule"; id: string; name: string; reason: string };
export type RebuildResult = {
  /** Companies and schedules recreated. */
  companies: number;
  schedules: number;
  /** What the file names that this server holds or can't take, and why. */
  skipped: RebuildSkip[];
  /** Retired addresses of a recreated company or schedule held here by another one (this server's stays). */
  skippedAddresses: number;
  /** Card #719 slice 2b: tombstones of the file added here (their addresses stay reserved), and entities
   *  the file lists as erased that are here and not erased (left as they are). */
  reserved: number;
  erasedInFileKeptHere: number;
  /** Schedules made ready, and those left 'rebuilding' (Resume or Discard them). */
  done: string[];
  unfinished: string[];
  error?: string;
};

/** Tx1's lock statements, in order (the lock-order harness runs the same list). The actor's login
 *  (FOR KEY SHARE, recheckServerAdmin) comes after them. */
/** Card #719 slice 2b: why a company or schedule the file names is skipped when this server erased it. */
export const ERASED_HERE = "it was erased on this server";

export const REBUILD_TX1_LOCKS: { label: string; sql: string }[] = [
  { label: "first-run lock", sql: FIRST_RUN_LOCK_SQL }, // card #760: first, before any table lock
  { label: "ROW EXCLUSIVE schedules", sql: `LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE` },
  { label: "ROW EXCLUSIVE companies", sql: `LOCK TABLE yosched_dir."companies" IN ROW EXCLUSIVE MODE` },
  { label: "ROW EXCLUSIVE schedule_addresses", sql: `LOCK TABLE yosched_dir."schedule_addresses" IN ROW EXCLUSIVE MODE` },
  { label: "ROW EXCLUSIVE company_addresses", sql: `LOCK TABLE yosched_dir."company_addresses" IN ROW EXCLUSIVE MODE` },
  // Card #796: a company made again gets its backup key and settings from the file.
  { label: "ROW EXCLUSIVE company_backup_keys", sql: `LOCK TABLE yosched_dir."company_backup_keys" IN ROW EXCLUSIVE MODE` },
  { label: "ROW EXCLUSIVE company_backup_settings", sql: `LOCK TABLE yosched_dir."company_backup_settings" IN ROW EXCLUSIVE MODE` },
];

/** An uploaded logins backup (or a server file: its directory part), decoded with its passphrase (and key
 *  file) and checked against this server's directory migrations. A schedule backup or a package is refused with its own sentence;
 *  rebuildFromLoginsBackup refuses a format older than 5. */
export async function readRebuildFile(bytes: Buffer, passphrase: string, keyFile: Buffer | null): Promise<DirectoryPayload> {
  const { decodeBackup } = await import("@/lib/backup/format");
  const { validateDirectoryPayload, dirMigrations } = await import("@/lib/backup/directory");
  const { dirPrisma } = await import("./client");
  let decoded = await decodeBackup(bytes, passphrase, { keyFile }); // CPU work, before any lock
  // Card #753 E1: a server file rebuilds from its directory part (the logins backup inside it).
  if (decoded && typeof decoded === "object" && (decoded as { kind?: unknown }).kind === "server-backup") {
    decoded = await (await import("@/lib/backup/service")).serverFileDirectoryPart(decoded);
  }
  const db: Db = {
    query: <T>(sql: string, ...params: unknown[]) => dirPrisma().$queryRawUnsafe<T[]>(sql, ...params),
    exec: (sql: string, ...params: unknown[]) => dirPrisma().$executeRawUnsafe(sql, ...params),
  };
  return validateDirectoryPayload(decoded, await dirMigrations(db));
}

const byId = <T extends { id: string }>(a: T, b: T) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const key = (companyId: string, slug: string) => JSON.stringify([companyId, slug]);

/** One insert that may meet an address taken since the read (another writer's claim): rolled back to
 *  its savepoint and reported false. */
async function tryInsert(client: Client, sql: string, params: unknown[]): Promise<boolean> {
  await client.query("SAVEPOINT rebuild_row");
  try {
    await client.query(sql, params);
    await client.query("RELEASE SAVEPOINT rebuild_row");
    return true;
  } catch (e) {
    await client.query("ROLLBACK TO SAVEPOINT rebuild_row");
    if (isUniqueViolation(e)) return false;
    throw e;
  }
}

/** Tx1 on the run's client (which holds the provisioning lock). Returns the schedules to build. */
async function insertMissing(client: Client, who: ActorClaims | RunAuthority, payload: DirectoryPayload, out: RebuildResult): Promise<{ toBuild: { id: string; companyId: string }[]; creatorName: string }> {
  const d = payload.directory!;
  await client.query("BEGIN");
  try {
    for (const step of REBUILD_TX1_LOCKS) await client.query(step.sql);
    await assertFirstRunClosed(client);
    // Card #753 E2: a whole-server run checked its caller once, before its sign-ins step ended every session.
    const creatorName = isRunAuthority(who) ? who.name : (await recheckServerAdmin(client, who)).name;
    const by = isRunAuthority(who) ? who.by : who.loginId;
    const db: Db = {
      query: async <T,>(sql: string, ...p: unknown[]) => (await client.query(sql, p)).rows as T[],
      exec: async (sql: string, ...p: unknown[]) => (await client.query(sql, p)).rowCount ?? 0,
    };

    const coHere = new Map((await client.query<{ id: string; status: string }>(`SELECT "id", "status" FROM yosched_dir."companies"`)).rows.map((r) => [r.id, r.status]));
    const coSlug = new Map((await client.query<{ slug: string; companyId: string }>(`SELECT "slug", "companyId" FROM yosched_dir."company_addresses"`)).rows.map((r) => [r.slug, r.companyId]));
    const scHere = new Map((await client.query<{ id: string; status: string }>(`SELECT "id", "status" FROM yosched_dir."schedules"`)).rows.map((r) => [r.id, r.status]));
    const scKey = new Map((await client.query<{ companyId: string; slug: string; scheduleId: string }>(`SELECT "companyId", "slug", "scheduleId" FROM yosched_dir."schedule_addresses"`)).rows.map((r) => [key(r.companyId, r.slug), r.scheduleId]));
    const schemas = new Set((await client.query<{ n: string }>(`SELECT nspname AS n FROM pg_namespace`)).rows.map((r) => r.n));

    const recreated = new Set<string>();
    for (const c of [...d.companies].sort(byId)) {
      const st = coHere.get(c.id);
      if (st === "active") continue; // this server has it
      if (st === "erased") { out.skipped.push({ kind: "company", id: c.id, name: c.name, reason: ERASED_HERE }); continue; } // card #719 slice 2b
      if (st !== undefined) { out.skipped.push({ kind: "company", id: c.id, name: c.name, reason: "it is here but not in use" }); continue; }
      // Card #719: a company deleted in the file comes back deleted.
      if (coSlug.has(c.slug) || !(await tryInsert(client, `INSERT INTO yosched_dir."companies" ("id", "slug", "name", "status", "deletedAt", "updatedAt") VALUES ($1, $2, $3, 'active', $4::timestamptz, now())`, [c.id, c.slug, c.name, c.deletedAt ?? null]))) {
        out.skipped.push({ kind: "company", id: c.id, name: c.name, reason: "its address is taken here" });
        continue;
      }
      recreated.add(c.id); out.companies++; coSlug.set(c.slug, c.id);
      for (const a of d.companyAddresses) {
        if (a.companyId !== c.id || a.live) continue;
        const owner = coSlug.get(a.slug);
        if (owner === c.id) continue;
        if (owner !== undefined || !(await tryInsert(client, `INSERT INTO yosched_dir."company_addresses" ("slug", "companyId", "live") VALUES ($1, $2, false)`, [a.slug, c.id]))) { out.skippedAddresses++; continue; }
        coSlug.set(a.slug, c.id);
      }
    }

    // Card #796: each company made again takes its backup key and settings from a format-9 file (a company
    // that was here keeps its own).
    if (recreated.size) await restoreCompanyBackupPart(db, payload, recreated);

    // Card #719 slice 2b: the file's tombstones whose company is here now (recreated just above, or here
    // before); under Tx1's ROW EXCLUSIVE locks, each in a savepoint of its own (no lock of its own).
    if (d.erased) {
      const t = await insertTombstones(db, d.erased);
      out.reserved += t.reserved; out.erasedInFileKeptHere += t.erasedInFileKeptHere; out.skippedAddresses += t.skippedAddresses;
      out.skipped.push(...t.skipped);
    }

    const toBuild: { id: string; companyId: string }[] = [];
    // Card #719: which companies are deleted after the inserts above (here, or recreated deleted).
    const coDeleted = new Set((await client.query<{ id: string }>(`SELECT "id" FROM yosched_dir."companies" WHERE "deletedAt" IS NOT NULL`)).rows.map((r) => r.id));
    for (const s of [...d.schedules].sort(byId)) {
      const skip = (reason: string) => { out.skipped.push({ kind: "schedule", id: s.id, name: s.name, reason }); };
      if (scHere.get(s.id) === "erased") { skip(ERASED_HERE); continue; } // card #719 slice 2b
      if (scHere.has(s.id)) continue; // this server has it
      // Card #753 slice C: only a file made before the first schedule's move has a schedule outside s_<id>.
      if (s.schemaName !== `s_${s.id}`) { skip("it is the first schedule, in the old shared storage"); continue; }
      const co = coHere.get(s.companyId);
      if (!recreated.has(s.companyId) && co !== "active") {
        skip(co === undefined ? "its company was not rebuilt" : co === "erased" ? "its company was erased on this server" : "its company is here but not in use");
        continue;
      }
      if (schemas.has(s.schemaName)) { skip("its storage area already exists here"); continue; }
      if (scKey.has(key(s.companyId, s.slug)) || !(await tryInsert(client,
        `INSERT INTO yosched_dir."schedules" ("id", "companyId", "slug", "name", "schemaName", "status", "deletedAt", "deletedWithCompany", "updatedAt") VALUES ($1, $2, $3, $4, $5, 'rebuilding', $6::timestamptz, $7, now())`,
        // Card #719: a schedule deleted in the file comes back deleted ("with its company" only while that company is deleted here).
        [s.id, s.companyId, s.slug, s.name, assertNewScheduleSchema(`s_${s.id}`), s.deletedAt ?? null, !!s.deletedAt && s.deletedWithCompany === true && coDeleted.has(s.companyId)]))) { skip("its address is taken here"); continue; }
      out.schedules++; toBuild.push({ id: s.id, companyId: s.companyId }); scKey.set(key(s.companyId, s.slug), s.id);
      for (const a of d.scheduleAddresses) {
        if (a.scheduleId !== s.id || a.live) continue;
        const owner = scKey.get(key(a.companyId, a.slug));
        if (owner === s.id) continue;
        if (owner !== undefined || !(await tryInsert(client, `INSERT INTO yosched_dir."schedule_addresses" ("companyId", "slug", "scheduleId", "live") VALUES ($1, $2, $3, false)`, [a.companyId, a.slug, s.id]))) { out.skippedAddresses++; continue; }
        scKey.set(key(a.companyId, a.slug), s.id);
      }
    }

    // The recreated companies' administrators, whose logins are here (held KEY SHARE until commit).
    const admins = (payload.companyAdmins ?? []).filter((a) => recreated.has(a.companyId));
    if (admins.length) {
      const present = new Set((await client.query<{ id: string }>(
        `SELECT "id" FROM yosched_dir."logins" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR KEY SHARE`, [[...new Set(admins.map((a) => a.loginId))]])).rows.map((r) => r.id));
      for (const a of admins) {
        if (!present.has(a.loginId)) continue;
        await client.query(`INSERT INTO yosched_dir."company_admins" ("companyId", "loginId", "createdBy") VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [a.companyId, a.loginId, by]);
      }
    }

    await assertAddressInvariant(db);
    await client.query("COMMIT");
    return { toBuild, creatorName };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** Remove the half-made storage area of a schedule still 'rebuilding' (only exactly s_<its id>), in its
 *  own transaction on the run's client. */
async function dropOwnSchema(client: Client, id: string): Promise<void> {
  const schema = assertNewScheduleSchema(`s_${id}`);
  await client.query("BEGIN");
  try {
    const row = (await client.query<{ status: string; schemaName: string }>(`SELECT "status", "schemaName" FROM yosched_dir."schedules" WHERE "id" = $1 FOR UPDATE`, [id])).rows[0];
    if (!row || row.status !== "rebuilding" || row.schemaName !== schema) throw new NotRebuildingError();
    await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** Build one 'rebuilding' schedule on the run's client (which holds the provisioning lock): its own
 *  half-made storage area dropped, made again from this build's migrations, then the ready flip with
 *  the session, server-administrator and first-run rechecks. */
async function buildRebuilding(client: Client, s: { id: string; companyId: string }, who: ActorClaims | RunAuthority, creatorName: string, hooks: RebuildHooks): Promise<void> {
  const schema = assertNewScheduleSchema(`s_${s.id}`);
  await dropOwnSchema(client, s.id);
  await buildScheduleSchema(client, schema);
  if (hooks.beforeFlip) await hooks.beforeFlip(client, schema, s.id);
  await readyFlip(client, s.id, schema, isRunAuthority(who)
    // Card #753 E2: the run fills it from the file next; no member and no session recheck (see insertMissing).
    ? { companyId: s.companyId, creator: null, defaultGroups: true, expected: "rebuilding" }
    : { companyId: s.companyId, creator: { loginId: who.loginId, name: creatorName }, defaultGroups: true, expected: "rebuilding", serverAdmin: who });
}

/** A run's connection: the provisioning lock (waited for up to 60 s), its timeouts, and an overall
 *  limit after which the connection is ended. */
async function withRunClient<T>(limitMs: number, fn: (client: Client) => Promise<T>): Promise<T> {
  const client = await provisioningClient();
  const timer = setTimeout(() => { void client.end().catch(() => {}); }, limitMs);
  try {
    await lockProvisioning(client, "60s");
    await client.query(`SET lock_timeout = '15s'; SET statement_timeout = '120s'`);
    return await fn(client);
  } finally {
    clearTimeout(timer);
    await unlockProvisioning(client).catch(() => {});
    await client.end().catch(() => {});
    await listSchedules({ fresh: true }).catch(() => {}); // this process's cache learns the new statuses now
  }
}

/** Rebuild what the logins backup names and this server doesn't have. Refused (nothing changed) when
 *  the actor's session ended, the actor isn't a server administrator, or first-run setup is open. */
export async function rebuildFromLoginsBackup(actor: ActorClaims, payload: DirectoryPayload, hooks: RebuildHooks = {}): Promise<RebuildResult> {
  if (payload.format < 5 || !payload.directory) throw new BackupFileError("This logins backup is from an older YoSched: it doesn't list the companies and schedules. Make a new logins backup on the old server.");
  validateDirectoryMeta(payload);
  return withRunClient(PROVISION_TIMEOUT_MS * Math.max(1, payload.directory.schedules.length), (client) => rebuildOn(client, actor, payload, hooks));
}

async function rebuildOn(client: Client, who: ActorClaims | RunAuthority, payload: DirectoryPayload, hooks: RebuildHooks): Promise<RebuildResult> {
  const out: RebuildResult = { companies: 0, schedules: 0, skipped: [], skippedAddresses: 0, reserved: 0, erasedInFileKeptHere: 0, done: [], unfinished: [] };
  const { toBuild, creatorName } = await insertMissing(client, who, payload, out);
  for (const [i, s] of toBuild.entries()) {
    try {
      await buildRebuilding(client, s, who, creatorName, hooks);
      out.done.push(s.id);
    } catch (e) {
      out.error = e instanceof Error ? e.message : String(e);
      out.unfinished = toBuild.slice(i).map((x) => x.id);
      console.error(`[schedules] rebuilding schedule ${s.id} failed (Resume or Discard it): ${out.error}`);
      break;
    }
  }
  return out;
}

/** Card #753 E2: the rebuild inside a whole-server run, on the run's own connection, which already holds the
 *  provisioning lock (taking it again on another connection would wait on the run itself). The run's authority,
 *  never a session: the run's sign-ins step ended every session. */
export async function rebuildInRun(client: Client, authority: RunAuthority, payload: DirectoryPayload, hooks: RebuildHooks = {}): Promise<RebuildResult> {
  if (!isRunAuthority(authority)) throw new Error("internal: a rebuild in a run needs the run's authority");
  if (payload.format < 5 || !payload.directory) throw new BackupFileError("This logins backup is from an older YoSched: it doesn't list the companies and schedules. Make a new logins backup on the old server.");
  validateDirectoryMeta(payload);
  return rebuildOn(client, authority, payload, hooks);
}

/** After the lock wait: the row is still 'rebuilding' and the actor still a signed-in server
 *  administrator. Its own short transaction; returns the row's company. */
async function recheckRebuilding(client: Client, actor: ActorClaims, id: string): Promise<{ companyId: string; creatorName: string }> {
  await client.query("BEGIN");
  try {
    const row = (await client.query<{ status: string; schemaName: string; companyId: string }>(
      `SELECT "status", "schemaName", "companyId" FROM yosched_dir."schedules" WHERE "id" = $1 FOR UPDATE`, [id])).rows[0];
    const { name } = await recheckServerAdmin(client, actor);
    if (!row || row.status !== "rebuilding" || row.schemaName !== `s_${id}`) throw new NotRebuildingError();
    await client.query("COMMIT");
    return { companyId: row.companyId, creatorName: name };
  } catch (e) {
    await client.query("ROLLBACK").catch(() => {});
    throw e;
  }
}

/** Finish a schedule a rebuild left 'rebuilding'. Throws on failure (the row stays). */
export async function resumeRebuilding(actor: ActorClaims, id: string, hooks: RebuildHooks = {}): Promise<{ id: string; status: "ready" }> {
  return withRunClient(PROVISION_TIMEOUT_MS, async (client) => {
    const { companyId, creatorName } = await recheckRebuilding(client, actor, id);
    await buildRebuilding(client, { id, companyId }, actor, creatorName, hooks);
    return { id, status: "ready" as const };
  });
}

/** Remove a schedule a rebuild left 'rebuilding': its storage area (only s_<its id>), its row and its
 *  addresses. One transaction: the schedules lock, the row, then the session recheck. */
export async function discardRebuilding(actor: ActorClaims, id: string): Promise<void> {
  await withRunClient(PROVISION_TIMEOUT_MS, async (client) => {
    const schema = assertNewScheduleSchema(`s_${id}`);
    await client.query("BEGIN");
    try {
      await client.query(`LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`);
      const row = (await client.query<{ status: string; schemaName: string }>(`SELECT "status", "schemaName" FROM yosched_dir."schedules" WHERE "id" = $1 FOR UPDATE`, [id])).rows[0];
      await recheckServerAdmin(client, actor);
      if (!row || row.status !== "rebuilding" || row.schemaName !== schema) throw new NotRebuildingError();
      await client.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await client.query(`DELETE FROM yosched_dir."schedules" WHERE "id" = $1`, [id]);
      await client.query("COMMIT");
    } catch (e) {
      await client.query("ROLLBACK").catch(() => {});
      throw e;
    }
  });
}
