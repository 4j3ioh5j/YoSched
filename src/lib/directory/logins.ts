import { randomBytes } from "node:crypto";
import { dirPrisma } from "./client";
import { assertSchemaName } from "./db-url";
import { advisoryXactLock } from "../advisory-lock";
import type { Login } from "../../generated/dir/client";

// Card #612 S2: sign-ins live in the directory (yosched_dir.logins), shared by every schedule a
// login is given access to. A schedule's access is its own users row whose loginId names the
// login. Only server administrators manage sign-in details (owner decision #87); the person
// themselves may change their own password and two-factor sign-in.
//
// Directory writes are outside every schedule's write gate (they are not schedule data). The
// database mirrors the credential columns into the first schedule's users table for one release.

export type { Login };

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

/** A wrong password or code: count it, and lock the login after too many. Returns the new count. */
export async function recordFailedAttempt(loginId: string): Promise<{ attempts: number; locked: boolean }> {
  const row = await dirPrisma().login.update({ where: { id: loginId }, data: { failedAttempts: { increment: 1 } }, select: { failedAttempts: true } });
  const locked = row.failedAttempts >= MAX_FAILED_ATTEMPTS;
  if (locked) await dirPrisma().login.update({ where: { id: loginId }, data: { lockedUntil: new Date(Date.now() + LOCKOUT_MINUTES * 60_000) } });
  return { attempts: row.failedAttempts, locked };
}

export async function clearFailedAttempts(loginId: string): Promise<void> {
  await dirPrisma().login.updateMany({ where: { id: loginId, OR: [{ failedAttempts: { gt: 0 } }, { lockedUntil: { not: null } }] }, data: { failedAttempts: 0, lockedUntil: null } });
}

// --- Self-service (the signed-in person, on their own login) ---

/** Your own new password: clears a pending forced change and ends every other session. */
export async function setOwnPassword(loginId: string, passwordHash: string): Promise<void> {
  await dirPrisma().login.update({ where: { id: loginId }, data: { passwordHash, mustChangePassword: false, sessionVersion: { increment: 1 } } });
}

/** Enroll two-factor sign-in, only if not enrolled yet (a second browser can't replace the key). */
export async function enrollOwnTotp(loginId: string, encryptedSecret: string): Promise<boolean> {
  const { count } = await dirPrisma().login.updateMany({
    where: { id: loginId, totpEnabled: false },
    data: { totpSecret: encryptedSecret, totpEnabled: true, sessionVersion: { increment: 1 } },
  });
  return count === 1;
}

export async function disableOwnTotp(loginId: string): Promise<void> {
  await dirPrisma().login.update({ where: { id: loginId }, data: { totpSecret: null, totpEnabled: false, sessionVersion: { increment: 1 } } });
}

// --- Server administrators only (the callers check isServerAdmin first) ---

export function createLogin(data: { email: string; name: string; passwordHash: string }): Promise<Login> {
  // An administrator-chosen password: the person replaces it at first sign-in.
  return dirPrisma().login.create({ data: { ...data, mustChangePassword: true } });
}

/** A password set by an administrator: replaced by the person at their next sign-in (unless it
 *  is the administrator's own), lifts a lockout, and ends the login's sessions. */
export async function adminSetPassword(loginId: string, passwordHash: string, mustChangePassword: boolean): Promise<void> {
  await dirPrisma().login.update({
    where: { id: loginId },
    data: { passwordHash, mustChangePassword, failedAttempts: 0, lockedUntil: null, sessionVersion: { increment: 1 } },
  });
}

export async function adminResetTotp(loginId: string): Promise<void> {
  await dirPrisma().login.update({ where: { id: loginId }, data: { totpSecret: null, totpEnabled: false, sessionVersion: { increment: 1 } } });
}

export async function adminSetEmail(loginId: string, email: string): Promise<void> {
  await dirPrisma().login.update({ where: { id: loginId }, data: { email, sessionVersion: { increment: 1 } } });
}

export async function deleteLogin(loginId: string): Promise<void> {
  await guardedServerAdminChange(loginId, async (tx) => { await tx.login.delete({ where: { id: loginId } }); });
}

/** Grant or revoke server administration. The last one can't be revoked: checked and changed in
 *  one directory transaction under a lock that every such change takes, so two concurrent
 *  revokes can't each see the other still in place. */
export async function setServerAdmin(loginId: string, value: boolean): Promise<void> {
  if (value) {
    await dirPrisma().login.update({ where: { id: loginId }, data: { isServerAdmin: true } });
    return;
  }
  await guardedServerAdminChange(loginId, async (tx) => { await tx.login.update({ where: { id: loginId }, data: { isServerAdmin: false } }); });
}

type DirTx = Parameters<Parameters<ReturnType<typeof dirPrisma>["$transaction"]>[0]>[0];

async function guardedServerAdminChange(loginId: string, change: (tx: DirTx) => Promise<void>): Promise<void> {
  await dirPrisma().$transaction(async (tx) => {
    // The directory's own lock: current_schema() is yosched_dir here, so it never meets a schedule's.
    await advisoryXactLock(tx, "server-admins");
    const target = await tx.login.findUnique({ where: { id: loginId }, select: { isServerAdmin: true } });
    if (target?.isServerAdmin) {
      const others = await tx.login.count({ where: { isServerAdmin: true, id: { not: loginId } } });
      if (others === 0) throw new ServerAdminGuardError();
    }
    await change(tx);
  }, { timeout: 15_000, maxWait: 15_000 }).catch((e) => {
    // The database's own check at commit: no server administrator could sign in after this.
    if (isServerAdminGuardViolation(e)) throw new ServerAdminGuardError();
    throw e;
  });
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

// --- Reach: the schedules where a login has a users row (active or not) ---

/** Every schedule (ready or archived, from the directory itself) whose users table has a row for
 *  this login. One UNION ALL over those schedules' users tables, read through the directory
 *  connection by schema-qualified name (names checked against the schedule schema pattern). */
export async function loginReach(loginId: string): Promise<string[]> {
  const schedules = await dirPrisma().schedule.findMany({ where: { status: { in: ["ready", "archived"] } }, select: { id: true, schemaName: true } });
  const parts = schedules.map((s) => {
    const schema = assertSchemaName(s.schemaName);
    if (schema === "yosched_dir") throw new Error("the directory is not a schedule");
    return `SELECT '${s.id.replace(/[^a-z0-9]/gi, "")}'::text AS id FROM "${schema}"."users" WHERE "loginId" = $1`;
  });
  if (!parts.length) return [];
  const rows = await dirPrisma().$queryRawUnsafe<{ id: string }[]>(parts.join(" UNION ALL "), loginId);
  return [...new Set(rows.map((r) => r.id))];
}
