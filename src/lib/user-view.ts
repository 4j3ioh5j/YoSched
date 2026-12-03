// Shared shape + view helpers for the /users surface (the list route and the reset
// route). Kept here so both routes agree on what's selected, what's stripped before
// it reaches the client, and which rows are hidden.

import { hasUsersEdit } from "./user-admin-safety";
import { getLogins, type Login } from "./directory/logins";

// Shape selected for every user row — includes the linked staff (with its active state, used to
// hide deactivated-staff logins) and loginId. Card #612 S2: sign-in details (email, password,
// two-factor) live in the directory login, merged in by toClientUsers; the schedule's own row
// carries only access (group, staff link, active).
export const USER_SELECT = {
  id: true, name: true, groupId: true, staffId: true, isActive: true, createdAt: true, loginId: true,
  group: { select: { name: true, level: true, permissions: true } },
  staff: { select: { id: true, name: true, initials: true, isActive: true } },
} as const;

type LoginFields = Pick<Login, "email" | "passwordHash" | "totpEnabled" | "mustChangePassword" | "isServerAdmin">;

/** One row for the client, with its login's details. `loginComplete` (email + password: the
 *  activation gate) and `isShell` (no login: unlinking it deletes it, Rule 4). The hash never
 *  leaves the server. */
export function toClientUser<T extends { loginId: string | null }>(u: T, login: LoginFields | null | undefined) {
  const l = u.loginId ? login ?? null : null;
  return {
    ...u,
    email: l?.email ?? null,
    totpEnabled: l?.totpEnabled ?? false,
    mustChangePassword: l?.mustChangePassword ?? false,
    isServerAdmin: l?.isServerAdmin ?? false,
    loginComplete: !!l?.email && !!l?.passwordHash,
    isShell: !l,
  };
}

export async function toClientUsers<T extends { loginId: string | null }>(rows: T[]) {
  const logins = await getLogins(rows.map((r) => r.loginId).filter((x): x is string => !!x));
  return rows.map((r) => toClientUser(r, r.loginId ? logins.get(r.loginId) : null));
}

/** A staff-linked login whose staff member is INACTIVE is hidden from /users: the
 *  staff was deactivated and its login reset to a bare shell (it re-appears if the
 *  staff is reactivated). Effective administrators are never hidden — their logins
 *  are managed independently of staff active-state (the admin-skip in the staff
 *  lifecycle keeps them intact), so they must stay visible/manageable here. */
export function isHiddenStaffLogin(u: {
  isActive: boolean;
  group: { permissions: string[] } | null;
  staff: { isActive: boolean } | null;
}): boolean {
  if (!u.staff || u.staff.isActive) return false;
  const isAdmin = hasUsersEdit({ id: "", isActive: u.isActive, groupPermissions: u.group?.permissions ?? [] });
  return !isAdmin;
}
