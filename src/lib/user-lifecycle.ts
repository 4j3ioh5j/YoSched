// DB-bound chokepoint for the admin-safety invariant. Routes that can shrink the set
// of active administrators (users delete/update, group permission edit / delete) call
// assertUsersAdminSurvives BEFORE persisting; it throws AdminGuardError, which routes
// translate to HTTP 409. The set-counting logic is pure (src/lib/user-admin-safety.ts).
// Card #670: the authoritative check runs inside the write's transaction, under the users
// lock (writeWithUsersAdminCheck); an early call before it only answers fast.
//
// Scope note: this governs only what affects the invariant — isActive / group /
// existence. Credential & security writes (password change, failed-attempt/lockout,
// TOTP) do NOT pass through here; they can't change who can administer.

import { prisma } from "./prisma";
import { detachAction, type DetachAction } from "./staff-login-link";
import {
  type AdminUser,
  leavesNoActiveAdmin,
  withUserRemoved,
  withUserPatched,
  withGroupPermissions,
} from "./user-admin-safety";

export class AdminGuardError extends Error {
  constructor(message = "This change would leave no active administrator who can manage users.") {
    super(message);
    this.name = "AdminGuardError";
  }
}

export type UsersAdminChange =
  | { kind: "deleteUser"; userId: string }
  | { kind: "updateUser"; userId: string; isActive?: boolean; groupId?: string }
  | { kind: "updateGroupPermissions"; groupId: string; permissions: string[] };

type RawUser = { id: string; isActive: boolean; groupId: string; group: { permissions: string[] } };

function toAdminUser(u: RawUser): AdminUser {
  return { id: u.id, isActive: u.isActive, groupPermissions: u.group.permissions };
}

/** Throw AdminGuardError if applying `change` would leave zero active administrators
 *  (active users with effective users:edit). Reads the current user snapshot, applies
 *  the change in-memory, and counts. */
export async function assertUsersAdminSurvives(change: UsersAdminChange, db: Pick<typeof prisma, "user" | "group"> = prisma): Promise<void> {
  // Card #612 S4: db is the caller's transaction when the change is written in one (the access page).
  const raw: RawUser[] = await db.user.findMany({
    select: { id: true, isActive: true, groupId: true, group: { select: { permissions: true } } },
  });
  const users = raw.map(toAdminUser);

  let after: AdminUser[];
  switch (change.kind) {
    case "deleteUser":
      after = withUserRemoved(users, change.userId);
      break;
    case "updateUser": {
      const patch: Partial<Pick<AdminUser, "isActive" | "groupPermissions">> = {};
      if (change.isActive !== undefined) patch.isActive = change.isActive;
      if (change.groupId !== undefined) {
        const g = await db.group.findUnique({ where: { id: change.groupId }, select: { permissions: true } });
        patch.groupPermissions = g?.permissions ?? [];
      }
      after = withUserPatched(users, change.userId, patch);
      break;
    }
    case "updateGroupPermissions": {
      const memberIds = new Set(raw.filter((u) => u.groupId === change.groupId).map((u) => u.id));
      after = withGroupPermissions(users, memberIds, change.permissions);
      break;
    }
  }

  if (leavesNoActiveAdmin(after)) throw new AdminGuardError();
}

/** Card #670: the first statement of every transaction that runs the users-administrator check. SHARE ROW
 *  EXCLUSIVE conflicts with every writer of users (ROW EXCLUSIVE) and with itself, so two changes never both
 *  pass the check on the same snapshot. Unqualified: the transaction's search_path is exactly its schedule's
 *  schema (src/lib/prisma.ts), so this is the table its writes touch. The access page takes the same lock. */
export const LOCK_USERS_FOR_ADMIN_CHECK_SQL = `LOCK TABLE "users" IN SHARE ROW EXCLUSIVE MODE`;

type GuardTx = Parameters<Parameters<typeof prisma.$transaction>[0]>[0];

/** Card #670: the Users-page save paths. One transaction: the users lock, then the users-administrator
 *  check on that transaction (AdminGuardError), then the caller's write. A deadlock or a lock wait that
 *  ran out (isConcurrentChangeFailure) becomes ConcurrentChangeError (the routes answer 409, try again). */
export async function writeWithUsersAdminCheck<T>(change: UsersAdminChange | null, write: (tx: GuardTx) => Promise<T>): Promise<T> {
  try {
    return await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(LOCK_USERS_FOR_ADMIN_CHECK_SQL);
      if (change) await assertUsersAdminSurvives(change, tx);
      return write(tx);
    }, { timeout: 15_000, maxWait: 15_000 });
  } catch (e) {
    if (isConcurrentChangeFailure(e)) throw new ConcurrentChangeError();
    throw e;
  }
}

/** Card #670: a failure that means another change held the lock: a deadlock (40P01, P2034) or a lock wait that
 *  outlived the transaction's time limit (P2028). The caller answers 409, try again; nothing was written. */
export function isConcurrentChangeFailure(e: unknown): boolean {
  if (typeof e !== "object" || e === null) return false;
  const code = (e as { code?: unknown }).code;
  return code === "P2034" || code === "40P01" || code === "P2028" || /deadlock detected/.test(String((e as Error).message));
}

export class ConcurrentChangeError extends Error {
  constructor() { super("Someone else changed this at the same moment. Try again."); this.name = "ConcurrentChangeError"; }
}

// --- Staff-driven login side-effects ---
//
// Logins are created ON DEMAND (from /users, or the staff page's "Create login" link);
// staff are no longer given an automatic shell login. When a staff member is deactivated
// or deleted, or an admin unlinks a login, the link is removed by detachLoginForStaff:
// a never-completed shell (no email, no password) is deleted; any real login only has its
// staffId cleared — its credentials, active state, group, 2FA and saved views are kept.
// Neither branch can shrink the active-administrator set: detach changes no isActive or
// group, and a shell can never be active (activation requires email + password).

type TxClient = Pick<typeof prisma, "user" | "savedGraphView" | "savedQuestion">;

/** Remove the link between a staff member and its login (Rules 2 + 4). Pass the caller's
 *  transaction client so the staff mutation and the login cleanup commit together.
 *  Returns what happened. */
export async function detachLoginForStaff(staffId: string, db: TxClient = prisma): Promise<DetachAction> {
  const login = await db.user.findUnique({
    where: { staffId },
    select: { id: true, loginId: true },
  });
  return applyDetach(login, db);
}

/** Unlink a specific login from its staff member (the /users "— none —" choice). Same
 *  semantics as detachLoginForStaff. */
export async function unlinkLogin(userId: string, db: TxClient = prisma): Promise<DetachAction> {
  const login = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, loginId: true, staffId: true },
  });
  if (!login || !login.staffId) return "none"; // already unlinked: nothing to do
  return applyDetach(login, db);
}

async function applyDetach(
  login: { id: string; loginId: string | null } | null,
  db: TxClient,
): Promise<DetachAction> {
  const action = detachAction(login);
  if (action === "delete") {
    await db.savedGraphView.deleteMany({ where: { ownerId: login!.id, isShared: false } });
    await db.savedQuestion.deleteMany({ where: { ownerId: login!.id, isShared: false } });
    await db.user.delete({ where: { id: login!.id } });
  } else if (action === "detach") {
    await db.user.update({ where: { id: login!.id }, data: { staffId: null } });
  }
  return action;
}
