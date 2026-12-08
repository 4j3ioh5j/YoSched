import { auth } from "./auth";
import { prisma } from "./prisma";
import { NextResponse } from "next/server";
import { redirect, notFound } from "next/navigation";
import { NoScheduleError, ScheduleDeletedError, ScheduleErasedError } from "./schedule-context";
import { SCHEDULE_HEADER, REST_HEADER } from "./address";
import { ACCOUNT_PATH, MUST_CHANGE_QUERY } from "./must-change-password";
import { effectivePermissions } from "./permissions";
import { getEpoch } from "./auth-epoch";
import { getLogin, type Login } from "./directory/logins";
import { getServerSettings } from "./directory/server-settings";
import type { ActorClaims } from "./directory/dir-write";
import { sessionAccess, SETUP_2FA_QUERY, type SessionClaims } from "./require-totp";

export type Permission =
  | "schedule:view" | "schedule:edit" | "schedule:auto"
  | "requests:self" | "requests:view"
  | "staff:view" | "staff:edit"
  | "statistics:view" | "statistics:manage"
  | "settings:view" | "settings:edit" | "settings:autogen-priority" | "data:backup"
  | "users:view" | "users:edit"
  | "groups:view" | "groups:edit"
  | "manual:view";

type SessionOk = {
  error: null;
  /** session.user.id is the directory LOGIN id (card #612 S2). */
  session: { user: { id: string; email?: string | null; name?: string | null } };
  /** This schedule's users row: every piece of schedule data (owners, audit) uses it. */
  userId: string;
  /** The directory login: sign-in details and self-service only. */
  loginId: string;
  /** Owner decision #87: only server administrators manage sign-in details. */
  isServerAdmin: boolean;
  /** Card #612 S3a: the session's claims, rechecked under the row lock by every login write. */
  actor: ActorClaims;
  permissions: string[];
  groupLevel: number;
  groupName: string;
  staffId: string | null; // linked Staff record, if any (self-service requests)
  mustChangePassword?: undefined;
  mustSetUpTotp?: undefined;
};

type SessionErr = {
  error: NextResponse;
  session: null;
  /** Signed in, but must replace an admin-set password first (see getPageSession). */
  mustChangePassword?: true;
  /** Card #319: signed in with a password only, two-factor is required and not set up yet. */
  mustSetUpTotp?: true;
  userId?: undefined;
  loginId?: undefined;
  isServerAdmin?: undefined;
  actor?: undefined;
  permissions?: undefined;
  groupLevel?: undefined;
  groupName?: undefined;
  staffId?: undefined;
};

type SessionResult = SessionOk | SessionErr;

export type SessionOptions = {
  /** Let a person whose password must be changed through — ONLY for what /account needs to
   *  do that (the password route, its 2FA calls). Everything else gets a JSON 403. */
  allowPendingPasswordChange?: boolean;
  /** Card #319: let a password-only session of a login that has NOT set up two-factor through
   *  — ONLY for setting it up (the TOTP routes) and the password change. */
  allowPendingTotpSetup?: boolean;
};

/** The claims a login write rechecks (src/lib/directory/dir-write.ts). */
export function actorOf(claims: SessionClaims, loginId: string): ActorClaims {
  return { loginId, sv: (claims as { sv?: number }).sv, ep: (claims as { ep?: string }).ep };
}

const unauthorized = (): SessionErr => ({ error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }), session: null });

/** Card #319: is two-factor sign-in required for every login? A server security setting, in the
 *  directory since card #612 S3a. */
export async function isTotpRequired(): Promise<boolean> {
  return (await getServerSettings()).requireTotp === true;
}

export async function getSession(required?: Permission | Permission[], opts: SessionOptions = {}): Promise<SessionResult> {
  const session = await auth();
  if (!session?.user?.id) {
    return { error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }), session: null };
  }

  // Card #612 S2: the token names the directory login; access is this schedule's users row
  // linked to it (active). Sign-in state comes from the login, permissions from the row.
  const loginId = session.user.id;
  const [login, dbUser] = await Promise.all([
    getLogin(loginId),
    prisma.user.findUnique({
      where: { loginId },
      select: { id: true, isActive: true, staffId: true, group: { select: { permissions: true, level: true, name: true } } },
    }),
  ]);

  if (!login) return unauthorized();
  // Card #612 S3a: a login with no users row in THIS schedule gets 404 (the address names a
  // schedule it has no access to; whether that schedule exists is not revealed).
  if (!dbUser) return { error: NextResponse.json({ error: "Not found" }, { status: 404 }), session: null };
  if (!dbUser.isActive) return unauthorized();

  // Card #319: the session's generation and what it proved at sign-in, judged against the
  // database on every call. A revoked token (older session version, or issued before the
  // last restore) must sign in again; a password-only session of a login that hasn't set
  // up two-factor, while it is required, may only set it up.
  const [epoch, requireTotp] = await Promise.all([getEpoch(), isTotpRequired()]);
  const access = sessionAccess(session.user as SessionClaims, login, epoch, requireTotp);
  if (access === "signin") return unauthorized();

  // Forced password change: read from the DB on every call, so it holds even when the
  // session token predates the flag (an admin generated a password while they were signed
  // in) or was tampered with. Pages are redirected by getPageSession / the middleware.
  if (login.mustChangePassword && !opts.allowPendingPasswordChange) {
    return {
      error: NextResponse.json({ error: "You must change your password before continuing", mustChangePassword: true }, { status: 403 }),
      session: null,
      mustChangePassword: true,
    };
  }

  if (access === "setup" && !opts.allowPendingTotpSetup) {
    return {
      error: NextResponse.json({ error: "Set up two-factor sign-in before continuing", mustSetUpTotp: true }, { status: 403 }),
      session: null,
      mustSetUpTotp: true,
    };
  }

  // Authorization is group-based: every user belongs to a group (groupId NOT NULL), so
  // permissions, level, and name all come straight from it.
  const permissions = effectivePermissions(dbUser.group);
  const groupLevel = dbUser.group.level;
  const groupName = dbUser.group.name;

  if (required) {
    const needed = Array.isArray(required) ? required : [required];
    for (const perm of needed) {
      if (!permissions.includes(perm)) {
        return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }), session: null };
      }
    }
  }

  const user = session.user!;
  return {
    error: null, session: { user: user as { id: string } },
    userId: dbUser.id, loginId: login.id, isServerAdmin: login.isServerAdmin, actor: actorOf(session.user as SessionClaims, login.id),
    permissions, groupLevel, groupName, staffId: dbUser.staffId,
  };
}

type DirectorySessionOk = {
  error: null;
  /** The token's claims (card #319: secondFactor, sv, ep, totpVerifiedAt). */
  session: { user: { id: string; email?: string | null; name?: string | null } };
  loginId: string;
  login: Login;
  isServerAdmin: boolean;
  /** The session's claims, rechecked under the row lock by every login write. */
  actor: ActorClaims;
  mustChangePassword?: undefined;
  mustSetUpTotp?: undefined;
};

/** Card #612 S3a: the session of a DIRECTORY request (sign-in, account, the logins backup, the
 *  server security settings): the login alone, no schedule. The same checks as getSession on the
 *  login (session version, epoch, a pending password change, a required two-factor setup);
 *  serverAdmin: also require a server administrator (403). */
export async function getDirectorySession(opts: SessionOptions & { serverAdmin?: boolean } = {}): Promise<DirectorySessionOk | SessionErr> {
  const session = await auth();
  if (!session?.user?.id) return unauthorized();
  const login = await getLogin(session.user.id);
  if (!login) return unauthorized();
  const [epoch, requireTotp] = await Promise.all([getEpoch(), isTotpRequired()]);
  const access = sessionAccess(session.user as SessionClaims, login, epoch, requireTotp);
  if (access === "signin") return unauthorized();
  if (login.mustChangePassword && !opts.allowPendingPasswordChange) {
    return {
      error: NextResponse.json({ error: "You must change your password before continuing", mustChangePassword: true }, { status: 403 }),
      session: null,
      mustChangePassword: true,
    };
  }
  if (access === "setup" && !opts.allowPendingTotpSetup) {
    return {
      error: NextResponse.json({ error: "Set up two-factor sign-in before continuing", mustSetUpTotp: true }, { status: 403 }),
      session: null,
      mustSetUpTotp: true,
    };
  }
  if (opts.serverAdmin && !login.isServerAdmin) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }), session: null };
  return { error: null, session: { user: session.user as { id: string } }, loginId: login.id, login, isServerAdmin: login.isServerAdmin, actor: actorOf(session.user as SessionClaims, login.id) };
}

/** getSession for server-rendered PAGES: a pending password change (or, card #319, a
 *  required two-factor setup) redirects to /account
 *  (the database decides, so this also catches a session token that doesn't know yet).
 *  Any other error is returned for the page to handle as before. */
/** Card #683: the current address of the page this request asked for under an old address, or null. */
/** Card #613 slice 3c: a page of a company switched to another server (at its live or a retired address) forwards
 *  there first, to the same page. */
async function oldAddressTarget(): Promise<string | null> {
  const { headers } = await import("next/headers");
  let h: Headers;
  try { h = await headers(); } catch { return null; } // outside a request (a test, a script): nothing to forward
  const named = h.get(SCHEDULE_HEADER);
  const rest = h.get(REST_HEADER);
  if (!named || rest === null) return null; // not a schedule page (an API call never forwards)
  const [company, schedule, extra] = named.split("/");
  if (!company || !schedule || extra !== undefined) return null;
  const { forwardTarget, movedForwardTarget } = await import("@/lib/directory/addresses");
  return (await movedForwardTarget(company, schedule, rest)) ?? forwardTarget(company, schedule, rest);
}

export async function getPageSession(required?: Permission | Permission[]): Promise<SessionResult> {
  // Card #612 S3a (REVIEW #4055 follow-up): an address naming no schedule is the not-found page,
  // not an unhandled error.
  // Card #683: a page under an old address forwards (one hop) to where it is now.
  let result: SessionResult;
  try {
    result = await getSession(required);
  } catch (e) {
    // Card #719: a deleted schedule (at its live or a retired address) shows the deleted notice; one
    // erased for good (slice 2b; checked first: it is a ScheduleDeletedError too) the erased notice.
    if (e instanceof ScheduleErasedError) redirect("/go?erased=1");
    if (e instanceof ScheduleDeletedError) redirect("/go?deleted=1");
    // Card #613 3c: a switched company's page (CompanyMovedError is a NoScheduleError) forwards to its new server.
    if (!(e instanceof NoScheduleError)) throw e;
    const to = await oldAddressTarget();
    if (to) redirect(to);
    notFound();
  }
  if (result.error && result.mustChangePassword) redirect(`${ACCOUNT_PATH}?${MUST_CHANGE_QUERY}=1`);
  if (result.error && result.mustSetUpTotp) redirect(`${ACCOUNT_PATH}?${SETUP_2FA_QUERY}=1`);
  return result;
}
