import { randomBytes } from "node:crypto";
import { dirPrisma } from "./client";
import { assertSchemaName } from "./db-url";
import { retryOnceIfDropped } from "./db-errors";
import { dirWrite, type ActorClaims, type DirTx } from "./dir-write";
import { listSchedules, type ScheduleRow } from "./schedules";
import type { Login } from "../../generated/dir/client";

// Card #612 S2: sign-ins live in the directory (yosched_dir.logins), shared by every schedule a
// login is given access to. A schedule's access is its own users row whose loginId names the
// login. Only server administrators manage sign-in details (owner decision #87); the person
// themselves may change their own password and two-factor sign-in.
//
// Directory writes are outside every schedule's write gate (they are not schedule data). The
// database mirrors the credential columns into the first schedule's users table for one release.

export type { Login };
export type { ActorClaims };
export { SessionEndedError, NotServerAdminError } from "./dir-write";

export const MAX_FAILED_ATTEMPTS = 5;
export const LOCKOUT_MINUTES = 15;

/** The refusal shown when a change would leave no server administrator who can sign in. */
export const SERVER_ADMIN_GUARD = "This change would leave no server administrator who can sign in.";

export class ServerAdminGuardError extends Error {
  constructor(message = SERVER_ADMIN_GUARD) {
    super(message);
    this.name = "ServerAdminGuardError";
  }
}

/** True for the database's refusal of a change that would leave no server administrator who can
 *  sign in (SQLSTATE P0612, yosched_dir.assert_usable_server_admin). Prisma's driver adapter
 *  nests the database error at different depths for a statement and a commit: search it all. */
export function isServerAdminGuardViolation(e: unknown): boolean {
  if (!e || typeof e !== "object") return false;
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number): boolean => {
    if (!v || typeof v !== "object" || seen.has(v) || depth > 6) return false;
    seen.add(v);
    const o = v as Record<string, unknown>;
    if (o.code === "P0612" || o.originalCode === "P0612") return true;
    if (typeof o.message === "string" && /\bP0612\b|no server administrator could sign in/.test(o.message)) return true;
    return Object.keys(o).some((k) => walk(o[k], depth + 1)) || walk(o.cause, depth + 1);
  };
  return walk(e, 0);
}

export function findLoginByEmail(email: string): Promise<Login | null> {
  return dirPrisma().login.findUnique({ where: { email } });
}

export function getLogin(id: string): Promise<Login | null> {
  return dirPrisma().login.findUnique({ where: { id } });
}

export async function getLogins(ids: string[]): Promise<Map<string, Login>> {
  if (!ids.length) return new Map();
  const rows = await dirPrisma().login.findMany({ where: { id: { in: ids } } });
  return new Map(rows.map((l) => [l.id, l]));
}

// Card #612 S3a: every write below runs in dirWrite (src/lib/directory/dir-write.ts), which takes
// the locks in the one order every writer uses. A write on behalf of a signed-in person passes
// their session (actor): it is rechecked under the row lock, and a session that ended writes
// nothing (SessionEndedError → 401).

/** A wrong password or code: count it, and lock the login after too many. Returns the new count.
 *  Sign-in has no session yet (no actor). */
export async function recordFailedAttempt(loginId: string): Promise<{ attempts: number; locked: boolean }> {
  return dirWrite({ logins: [loginId] }, async (tx) => {
    const row = await tx.login.update({ where: { id: loginId }, data: { failedAttempts: { increment: 1 } }, select: { failedAttempts: true } });
    const locked = row.failedAttempts >= MAX_FAILED_ATTEMPTS;
    if (locked) await tx.login.update({ where: { id: loginId }, data: { lockedUntil: new Date(Date.now() + LOCKOUT_MINUTES * 60_000) } });
    return { attempts: row.failedAttempts, locked };
  });
}

export async function clearFailedAttempts(loginId: string): Promise<void> {
  await dirWrite({ logins: [loginId] }, async (tx) => {
    await tx.login.updateMany({ where: { id: loginId, OR: [{ failedAttempts: { gt: 0 } }, { lockedUntil: { not: null } }] }, data: { failedAttempts: 0, lockedUntil: null } });
  });
}

// --- Self-service (the signed-in person, on their own login) ---

/** Your own new password: clears a pending forced change and ends every other session. */
export async function setOwnPassword(actor: ActorClaims, passwordHash: string): Promise<void> {
  await dirWrite({ actor, logins: [] }, async (tx) => {
    await tx.login.update({ where: { id: actor.loginId }, data: { passwordHash, mustChangePassword: false, sessionVersion: { increment: 1 } } });
  });
}

/** Enroll two-factor sign-in, only if not enrolled yet (a second browser can't replace the key). */
export async function enrollOwnTotp(actor: ActorClaims, encryptedSecret: string): Promise<boolean> {
  return dirWrite({ actor, logins: [] }, async (tx) => {
    const { count } = await tx.login.updateMany({
      where: { id: actor.loginId, totpEnabled: false },
      data: { totpSecret: encryptedSecret, totpEnabled: true, sessionVersion: { increment: 1 } },
    });
    return count === 1;
  });
}

export async function disableOwnTotp(actor: ActorClaims): Promise<void> {
  await dirWrite({ actor, logins: [] }, async (tx) => {
    await tx.login.update({ where: { id: actor.loginId }, data: { totpSecret: null, totpEnabled: false, sessionVersion: { increment: 1 } } });
  });
}

// --- Server administrators only (rechecked under the lock: requireServerAdmin) ---

export async function createLogin(actor: ActorClaims, data: { email: string; name: string; passwordHash: string }): Promise<Login> {
  // An administrator-chosen password: the person replaces it at first sign-in.
  return dirWrite({ actor, requireServerAdmin: true, logins: [] }, (tx) => tx.login.create({ data: { ...data, mustChangePassword: true } }));
}

/** A password set by an administrator: replaced by the person at their next sign-in (unless it
 *  is the administrator's own), lifts a lockout, and ends the login's sessions. */
export async function adminSetPassword(actor: ActorClaims, loginId: string, passwordHash: string, mustChangePassword: boolean): Promise<void> {
  await dirWrite({ actor, requireServerAdmin: true, logins: [loginId] }, async (tx) => {
    await tx.login.update({
      where: { id: loginId },
      data: { passwordHash, mustChangePassword, failedAttempts: 0, lockedUntil: null, sessionVersion: { increment: 1 } },
    });
  });
}

export async function adminResetTotp(actor: ActorClaims, loginId: string): Promise<void> {
  await dirWrite({ actor, requireServerAdmin: true, logins: [loginId] }, async (tx) => {
    await tx.login.update({ where: { id: loginId }, data: { totpSecret: null, totpEnabled: false, sessionVersion: { increment: 1 } } });
  });
}

export async function adminSetEmail(actor: ActorClaims, loginId: string, email: string): Promise<void> {
  await dirWrite({ actor, requireServerAdmin: true, logins: [loginId] }, async (tx) => {
    await tx.login.update({ where: { id: loginId }, data: { email, sessionVersion: { increment: 1 } } });
  });
}

/** Several of one login's sign-in details from one save (the Users page), applied together in ONE
 *  directory write: all or none, and at most one session bump. Applied one by one, the first
 *  change of the administrator's OWN email or password ended the session the next change was
 *  checked against (REVIEW #4055). Giving up server administration takes the guarded path. */
export async function adminUpdateLogin(
  actor: ActorClaims,
  loginId: string,
  c: { email?: string; password?: { hash: string; mustChange: boolean }; isServerAdmin?: boolean },
): Promise<void> {
  const data: Record<string, unknown> = {};
  if (c.email !== undefined) data.email = c.email;
  if (c.password) Object.assign(data, { passwordHash: c.password.hash, mustChangePassword: c.password.mustChange, failedAttempts: 0, lockedUntil: null });
  if (typeof c.isServerAdmin === "boolean") data.isServerAdmin = c.isServerAdmin;
  if (c.email !== undefined || c.password) Object.assign(data, { sessionVersion: { increment: 1 } }); // once, for both
  if (Object.keys(data).length === 0) return;
  const change = async (tx: DirTx) => { await tx.login.update({ where: { id: loginId }, data }); };
  if (c.isServerAdmin === false) return guardedServerAdminChange(actor, loginId, change);
  await dirWrite({ actor, requireServerAdmin: true, logins: [loginId] }, change);
}

/** Delete a login that reaches no schedule. Card #612 S3b: "no access" is decided INSIDE the directory
 *  write, after its SHARE lock on the schedules table, from a fresh read; so a copy made ready after the
 *  caller's own check keeps the login (and the copied access). Returns whether it was deleted. */
export async function deleteLogin(actor: ActorClaims, loginId: string): Promise<boolean> {
  let deleted = false;
  await guardedServerAdminChange(actor, loginId, async (tx) => {
    if ((await reachIn(tx, loginId)).length > 0) return;
    await tx.companyAdmin.deleteMany({ where: { loginId } }); // none (reach counts them); kept for safety
    await tx.login.delete({ where: { id: loginId } });
    deleted = true;
  });
  return deleted;
}

/** Grant or revoke server administration. The last one can't be revoked: checked and changed in
 *  one directory transaction under a lock that every such change takes, so two concurrent
 *  revokes can't each see the other still in place. */
export async function setServerAdmin(actor: ActorClaims, loginId: string, value: boolean): Promise<void> {
  if (value) {
    await dirWrite({ actor, requireServerAdmin: true, logins: [loginId] }, async (tx) => {
      await tx.login.update({ where: { id: loginId }, data: { isServerAdmin: true } });
    });
    return;
  }
  await guardedServerAdminChange(actor, loginId, async (tx) => { await tx.login.update({ where: { id: loginId }, data: { isServerAdmin: false } }); });
}

/** Card #802: a refusal of a change on the server's page, with its HTTP status. */
export class ServerAdminChangeError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) {
    super(message);
    this.name = "ServerAdminChangeError";
  }
}
const CHANGED = "This person was changed or removed since the page loaded. Reload the page.";
export const MAX_ADMIN_EMAIL = 320;

/** Card #802: make the person who signs in with this email a server administrator. The email is looked up
 *  exactly as sign-in looks it up (findLoginByEmail), so Add finds who sign-in would. Rechecked under the
 *  login's row lock: still there, still signing in with that email (review #5372: an email changed or moved
 *  meanwhile is refused as changed, never granted to whoever holds the login now), not already one. */
export async function addServerAdminByEmail(actor: ActorClaims, email: string,
  hooks: { /** Tests: after the lookup, before the directory write. */ afterLookup?: () => Promise<void> } = {}): Promise<{ id: string; name: string; email: string | null }> {
  if (typeof email !== "string" || email.length === 0 || email.length > MAX_ADMIN_EMAIL) {
    throw new ServerAdminChangeError("Give the email the person signs in with.", 400);
  }
  const found = await findLoginByEmail(email);
  if (!found) throw new ServerAdminChangeError("Nobody signs in on this server with that email. Add them to a schedule first.", 404);
  await hooks.afterLookup?.();
  return dirWrite({ actor, requireServerAdmin: true, logins: [found.id] }, async (tx, ctx) => {
    const now = ctx.logins.get(found.id);
    if (!now) throw new ServerAdminChangeError(CHANGED, 404);
    // Read under the row lock dirWrite holds: the email can't change until this commits.
    const still = await tx.login.findUnique({ where: { id: found.id }, select: { email: true } });
    if (still?.email !== found.email) throw new ServerAdminChangeError(CHANGED, 409);
    if (now.isServerAdmin) throw new ServerAdminChangeError(`${found.name} is already a server administrator.`, 409);
    const l = await tx.login.update({ where: { id: found.id }, data: { isServerAdmin: true }, select: { id: true, name: true, email: true } });
    return l;
  });
}

/** Card #802: stop this login being a server administrator (the last one never: the existing guard). One that
 *  is not one any more is refused as changed since the page loaded (409); one deleted, 404. */
export async function removeServerAdmin(actor: ActorClaims, loginId: string): Promise<void> {
  await guardedServerAdminChange(actor, loginId, async (tx) => {
    const now = await tx.login.findUnique({ where: { id: loginId }, select: { isServerAdmin: true } });
    if (!now) throw new ServerAdminChangeError(CHANGED, 404);
    if (!now.isServerAdmin) throw new ServerAdminChangeError(CHANGED, 409);
    await tx.login.update({ where: { id: loginId }, data: { isServerAdmin: false } });
  });
}

async function guardedServerAdminChange(actor: ActorClaims, loginId: string, change: (tx: DirTx) => Promise<void>): Promise<void> {
  // The server-admins lock is taken by dirWrite, LAST, after every table and row lock (PLAN r5).
  await dirWrite({ actor, requireServerAdmin: true, logins: [loginId], guarded: true }, async (tx) => {
    const target = await tx.login.findUnique({ where: { id: loginId }, select: { isServerAdmin: true } });
    if (target?.isServerAdmin) {
      const others = await tx.login.count({ where: { isServerAdmin: true, id: { not: loginId } } });
      if (others === 0) throw new ServerAdminGuardError();
    }
    await change(tx);
  }).catch((e) => {
    // The database's own check at commit: no server administrator could sign in after this.
    if (isServerAdminGuardViolation(e)) throw new ServerAdminGuardError();
    throw e;
  });
}

// --- The server's security settings (card #612 S3a), server administrators only ---

/** Save the two server security settings. Turning two-factor on needs the actor's own. */
export async function saveServerSecurity(actor: ActorClaims, v: { requireTotp: boolean; deviceTrustDays: number }): Promise<void> {
  await dirWrite({ actor, requireServerAdmin: true, logins: [] }, async (tx) => {
    if (v.requireTotp) {
      const me = await tx.login.findUnique({ where: { id: actor.loginId }, select: { totpEnabled: true } });
      if (!me?.totpEnabled) throw new OwnTotpRequiredError();
    }
    await tx.serverSettings.upsert({
      where: { id: "default" },
      update: { requireTotp: v.requireTotp, deviceTrustDays: v.deviceTrustDays },
      create: { id: "default", requireTotp: v.requireTotp, deviceTrustDays: v.deviceTrustDays },
    });
  });
}

export class OwnTotpRequiredError extends Error {
  constructor() { super("Set up two-factor sign-in for your own login first (Account page), then turn this on."); this.name = "OwnTotpRequiredError"; }
}

// --- The server's auth epoch (card #319): named by every session token and trusted-device cookie ---

const freshEpoch = () => randomBytes(24).toString("base64url");

export async function getDirEpoch(): Promise<string> {
  const row = await dirPrisma().dirAuthState.findUnique({ where: { id: "default" }, select: { epoch: true } });
  if (row) return row.epoch;
  await dirPrisma().$executeRaw`INSERT INTO "auth_state" ("id", "epoch", "updatedAt") VALUES ('default', ${freshEpoch()}, now()) ON CONFLICT ("id") DO NOTHING`;
  return (await dirPrisma().dirAuthState.findUniqueOrThrow({ where: { id: "default" }, select: { epoch: true } })).epoch;
}

/** SQL that replaces the epoch, for a caller's own transaction (first-run setup). */
export const ROTATE_DIR_EPOCH_SQL = `INSERT INTO yosched_dir."auth_state" ("id", "epoch", "updatedAt") VALUES ('default', $1, now())
  ON CONFLICT ("id") DO UPDATE SET "epoch" = EXCLUDED."epoch", "updatedAt" = now()`;
export const newEpochValue = freshEpoch;

// --- Sign-in history ---

export async function writeLoginLog(entry: { email: string; loginId?: string; success: boolean; reason?: string; ipAddress: string | null; userAgent: string | null }): Promise<void> {
  await dirPrisma().dirLoginLog.create({ data: entry });
}

export function recentLoginLogs(take = 100) {
  return dirPrisma().dirLoginLog.findMany({ orderBy: { createdAt: "desc" }, take });
}

/** Card #612 S4: may this login sign in? A server administrator, an administrator of an active
 *  company, or a login with an ACTIVE users row in at least one ready schedule (card #719: neither a
 *  deleted company nor a deleted schedule counts). The two roles are
 *  no access to any schedule's data by themselves: they reach the directory pages only. */
export async function loginMaySignIn(loginId: string): Promise<boolean> {
  const role = await dirPrisma().$queryRawUnsafe<unknown[]>(`${ROLE_HOLDERS_SQL} AND l."id" = $1 LIMIT 1`, loginId);
  if (role.length > 0) return true;
  const union = await activeUsersUnion(`"loginId" = $1 AND "isActive"`);
  if (!union) return false;
  const rows = await dirPrisma().$queryRawUnsafe<unknown[]>(`SELECT 1 FROM (${union}) a LIMIT 1`, loginId);
  return rows.length > 0;
}

/** The logins a role alone lets sign in (server administrators, administrators of active companies;
 *  card #719: not of a deleted one). */
export const ROLE_HOLDERS_SQL = `SELECT l."id" FROM yosched_dir."logins" l WHERE (l."isServerAdmin" OR EXISTS (SELECT 1 FROM yosched_dir."company_admins" ca
  JOIN yosched_dir."companies" c ON c."id" = ca."companyId" WHERE ca."loginId" = l."id" AND c."status" = 'active' AND c."deletedAt" IS NULL))`;

/** Card #719: the schedules whose users count for sign-in and are shown: ready, with a users table, and
 *  neither the schedule nor its company deleted. */
export const OPEN_SCHEDULES_SQL = `SELECT s."schemaName" FROM yosched_dir."schedules" s JOIN yosched_dir."companies" c ON c."id" = s."companyId"
  WHERE s."status" = 'ready' AND s."deletedAt" IS NULL AND c."deletedAt" IS NULL AND to_regclass(format('%I."users"', s."schemaName")) IS NOT NULL`;

/** Card #612 S3a/S4: the logins that may sign in (loginMaySignIn's set) and have not set up two-factor
 *  sign-in (the server security settings' "still need to set it up" count). */
export async function countActiveLoginsWithoutTotp(): Promise<number> {
  const union = await activeUsersUnion(`"isActive" AND "loginId" IS NOT NULL`);
  const users = union ? ` OR l."id" IN (SELECT "loginId" FROM (${union}) a)` : "";
  const rows = await dirPrisma().$queryRawUnsafe<{ n: number }[]>(
    `SELECT count(*)::int AS n FROM yosched_dir."logins" l WHERE NOT l."totpEnabled" AND (l."id" IN (${ROLE_HOLDERS_SQL})${users})`);
  return rows[0]?.n ?? 0;
}

/** Card #612 S3a: the ready schedules this login may open (an ACTIVE users row in each), as the
 *  directory lists them (a fresh read). Sorted by company, then schedule name. */
/** Card #612 S3b: each schedule this login may open, and whether its group there may back it up (what
 *  Copy schedule asks of a server administrator). */
export async function schedulesForLogin(loginId: string): Promise<(ScheduleRow & { canBackUp: boolean })[]> {
  // Card #719: never a deleted schedule, nor one of a deleted company (both reads say so).
  const ready = (await listSchedules({ fresh: true })).filter((r) => r.status === "ready" && !r.deleted);
  const exist = new Set((await dirPrisma().$queryRawUnsafe<{ schemaName: string }[]>(OPEN_SCHEDULES_SQL)).map((r) => r.schemaName));
  const candidates = ready.filter((r) => exist.has(r.schemaName) && r.schemaName !== "yosched_dir");
  if (!candidates.length) return [];
  const parts = candidates.map((r, i) => {
    const s = assertSchemaName(r.schemaName);
    return `SELECT ${i}::int AS i, ('data:backup' = ANY(g."permissions")) AS b FROM "${s}"."users" u JOIN "${s}"."groups" g ON g."id" = u."groupId" WHERE u."loginId" = $1 AND u."isActive"`;
  });
  const rows = await dirPrisma().$queryRawUnsafe<{ i: number; b: boolean }[]>(parts.join(" UNION ALL "), loginId);
  const hit = new Map(rows.map((r) => [r.i, r.b === true]));
  return candidates.map((r, i) => ({ ...r, canBackUp: hit.get(i) ?? false })).filter((_, i) => hit.has(i))
    .sort((a, b) => a.companySlug.localeCompare(b.companySlug) || a.name.localeCompare(b.name) || a.slug.localeCompare(b.slug));
}

/** SELECT "loginId" from every ready schedule's users table (the ones that exist; card #719: not deleted), filtered by
 *  where; null when there is none. Table existence is checked first: a missing table would
 *  fail the whole statement at parse time. */
async function activeUsersUnion(where: string): Promise<string | null> {
  const schedules = await dirPrisma().$queryRawUnsafe<{ schemaName: string }[]>(OPEN_SCHEDULES_SQL);
  const parts = schedules.flatMap((s) => {
    const schema = assertSchemaName(s.schemaName);
    if (schema === "yosched_dir") return [];
    return [`SELECT "loginId" FROM "${schema}"."users" WHERE ${where}`];
  });
  return parts.length ? parts.join(" UNION ALL ") : null;
}

// --- Reach: the schedules where a login has a users row (active or not) ---

/** Every schedule (ready or archived, from the directory itself; card #719: deleted ones too, which a
 *  restore brings back with their rows) whose users table has a row for
 *  this login, and ("company:<id>") every company it administers. One UNION ALL over those schedules' users tables, read through the directory
 *  connection by schema-qualified name (names checked against the schedule schema pattern). */
export async function loginReach(loginId: string): Promise<string[]> {
  // Card #719 slice 2b: outside a transaction, so an erase may drop a deleted schedule's schema between the
  // list and the read; read again once (the second list skips it: it is erased).
  return retryOnceIfDropped(() => reachIn(dirPrisma(), loginId));
}

/** loginReach on a given client: the directory itself, or a directory write's transaction. */
async function reachIn(db: Pick<DirTx, "schedule" | "$queryRawUnsafe">, loginId: string): Promise<string[]> {
  const schedules = await db.schedule.findMany({ where: { status: { in: ["ready", "archived"] } }, select: { id: true, schemaName: true } });
  const parts = schedules.map((s) => {
    const schema = assertSchemaName(s.schemaName);
    if (schema === "yosched_dir") throw new Error("the directory is not a schedule");
    return `SELECT '${s.id.replace(/[^a-z0-9]/gi, "")}'::text AS id FROM "${schema}"."users" WHERE "loginId" = $1`;
  });
  // Card #612 S4: a company administrator's role keeps the login too ("company:<id>").
  parts.push(`SELECT 'company:' || "companyId" AS id FROM yosched_dir."company_admins" WHERE "loginId" = $1`);
  const rows = await db.$queryRawUnsafe<{ id: string }[]>(parts.join(" UNION ALL "), loginId);
  return [...new Set(rows.map((r) => r.id))];
}
