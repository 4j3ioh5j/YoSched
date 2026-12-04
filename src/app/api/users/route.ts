import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth-guard";
import { validatePassword } from "@/lib/password";
import { assertUsersAdminSurvives, AdminGuardError, ConcurrentChangeError, unlinkLogin, writeWithUsersAdminCheck, type UsersAdminChange } from "@/lib/user-lifecycle";
import { parseStaffIdField, checkLinkTarget, isStaffIdUniqueViolation, linkTakenMessage, type LinkCheck } from "@/lib/staff-login-link";
import { Prisma } from "@/generated/prisma/client";
import { USER_SELECT, toClientUser, toClientUsers, isHiddenStaffLogin } from "@/lib/user-view";
import { findLoginByEmail, getLogin, createLogin, deleteLogin, adminUpdateLogin, loginReach, ServerAdminGuardError, isServerAdminGuardViolation, SERVER_ADMIN_GUARD } from "@/lib/directory/logins";
import { canManageGroupLevel } from "@/lib/permissions";
import { mustChangeAfterAdminSet } from "@/lib/must-change-password";
import { NextRequest, NextResponse } from "next/server";
import { hash } from "bcryptjs";
import { gated } from "@/lib/write-gate";

type Tx = Prisma.TransactionClient;

/** Raised inside a transaction to abort it with an HTTP error. */
class LinkError extends Error {
  constructor(public check: Extract<LinkCheck, { ok: false }>) {
    super(check.error);
  }
}

/** Rule 1: validate linking `userId` (null = a new login) to `staffId` inside the tx. */
async function assertLinkable(tx: Tx, staffId: string, userId: string | null) {
  const staff = await tx.staff.findUnique({ where: { id: staffId }, select: { id: true, initials: true, isActive: true } });
  const holder = await tx.user.findUnique({ where: { staffId }, select: { id: true, name: true } });
  const check = checkLinkTarget(staff, holder, userId);
  if (!check.ok) throw new LinkError(check);
}

/** Map write errors to JSON: link conflicts (incl. the unique-index race) and email clashes. */
async function linkConflictResponse(e: unknown, staffId: string | null): Promise<NextResponse | null> {
  if (e instanceof LinkError) return NextResponse.json({ error: e.check.error }, { status: e.check.status });
  if (isStaffIdUniqueViolation(e) && staffId) {
    // Lost a race with another link of the same staff member: report who holds it now.
    const staff = await prisma.staff.findUnique({ where: { id: staffId }, select: { initials: true } });
    const holder = await prisma.user.findUnique({ where: { staffId }, select: { name: true } });
    const error = staff && holder ? linkTakenMessage(staff.initials, holder.name) : "That staff member is already linked to another login";
    return NextResponse.json({ error }, { status: 409 });
  }
  return null;
}

async function handleGET() {
  const { error } = await getSession("users:view");
  if (error) return error;

  const users = await prisma.user.findMany({
    select: USER_SELECT,
    orderBy: { createdAt: "asc" },
  });
  // Hide non-admin logins still linked to an INACTIVE staff member (legacy rows from the
  // old reset-on-deactivate lifecycle; deactivation now unlinks instead).
  return NextResponse.json(await toClientUsers(users.filter((u) => !isHiddenStaffLogin(u))));
}

const forbidden = (error: string) => NextResponse.json({ error }, { status: 403 });
/** Owner decision #87 (card #612 S2): sign-in details are managed by server administrators only. */
const SERVER_ADMIN_ONLY = "Only a server administrator can set a password, change an email or create a login";
const UNKNOWN_LOGIN = "No login has that email. A server administrator must create this login first.";

function badPassword(password: string): NextResponse | null {
  const { valid, errors } = validatePassword(password);
  return valid ? null : NextResponse.json({ error: `Password requirements: ${errors.join(", ")}` }, { status: 400 });
}

const isUniqueViolation = (e: unknown) => !!e && typeof e === "object" && (e as { code?: unknown }).code === "P2002";

/** POST: give a login access to this schedule.
 *  - With a password (server administrators only): a NEW login is created with that password.
 *  - Without one: an EXISTING login is attached by its email (any users:edit administrator);
 *    an unknown email is refused, so only a server administrator ever creates a sign-in. */
async function handlePOST(req: NextRequest) {
  const result = await getSession("users:edit");
  if (result.error) return result.error;

  const { email, name, password, groupId, staffId: rawStaffId } = await req.json();
  const staffField = parseStaffIdField(rawStaffId);
  if (staffField.kind === "invalid") return NextResponse.json({ error: "Invalid staffId" }, { status: 400 });
  const linkStaffId = staffField.kind === "link" ? staffField.staffId : null;
  if (!email || !name) {
    return NextResponse.json({ error: "Email and name required" }, { status: 400 });
  }
  if (password && !result.isServerAdmin) return forbidden(SERVER_ADMIN_ONLY);
  if (password) { const bad = badPassword(password); if (bad) return bad; }

  if (groupId) {
    const targetGroup = await prisma.group.findUnique({ where: { id: groupId }, select: { level: true } });
    if (!targetGroup || !canManageGroupLevel(result.groupLevel, targetGroup.level)) {
      return NextResponse.json({ error: "Cannot assign user to a group above your level" }, { status: 403 });
    }
  }

  // Every user must belong to a group. Use the requested group, else fall back to "Staff".
  const defaultGroup = groupId ? undefined : await prisma.group.findUnique({ where: { name: "Staff" }, select: { id: true } });
  const finalGroupId = groupId || defaultGroup?.id;
  if (!finalGroupId) {
    return NextResponse.json({ error: 'No group specified and the default "Staff" group is missing' }, { status: 400 });
  }

  const existing = await findLoginByEmail(email);
  let loginId: string;
  let created = false;
  if (password) {
    if (existing) return NextResponse.json({ error: "Email already in use" }, { status: 409 });
    try {
      loginId = (await createLogin(result.actor, { email, name, passwordHash: await hash(password, 12) })).id;
      created = true;
    } catch (e) {
      if (isUniqueViolation(e)) return NextResponse.json({ error: "Email already in use" }, { status: 409 });
      throw e;
    }
  } else {
    if (!existing) return NextResponse.json({ error: UNKNOWN_LOGIN }, { status: 400 });
    loginId = existing.id;
  }

  try {
    const user = await prisma.$transaction(async (tx) => {
      if (linkStaffId) await assertLinkable(tx, linkStaffId, null);
      return tx.user.create({
        data: { name, groupId: finalGroupId, loginId, ...(linkStaffId ? { staffId: linkStaffId } : {}) },
        select: USER_SELECT,
      });
    });
    return NextResponse.json(toClientUser(user, await getLogin(loginId)));
  } catch (e) {
    if (created) await deleteLogin(result.actor, loginId).catch(() => {}); // nothing else can know a login made a moment ago
    if (isUniqueViolation(e) && !(isStaffIdUniqueViolation(e) && linkStaffId)) {
      return NextResponse.json({ error: "That login already has access to this schedule" }, { status: 409 });
    }
    const res = await linkConflictResponse(e, linkStaffId);
    if (res) return res;
    throw e;
  }
}

async function handlePUT(req: NextRequest) {
  const result = await getSession("users:edit");
  if (result.error) return result.error;

  const { id, email, name, password, groupId, isActive, staffId: rawStaffId, isServerAdmin } = await req.json();
  if (!id) return NextResponse.json({ error: "Missing id" }, { status: 400 });
  const staffField = parseStaffIdField(rawStaffId);
  if (staffField.kind === "invalid") return NextResponse.json({ error: "Invalid staffId" }, { status: 400 });
  if (isServerAdmin !== undefined && typeof isServerAdmin !== "boolean") return NextResponse.json({ error: "isServerAdmin must be true or false" }, { status: 400 });

  const targetUser = await prisma.user.findUnique({
    where: { id },
    select: { loginId: true, group: { select: { level: true } } },
  });
  if (!targetUser) return NextResponse.json({ error: "User not found" }, { status: 404 });
  if (!canManageGroupLevel(result.groupLevel, targetUser.group.level)) {
    return NextResponse.json({ error: "Cannot edit a user above your group level" }, { status: 403 });
  }
  if (!result.isServerAdmin && (password || typeof isServerAdmin === "boolean")) return forbidden(SERVER_ADMIN_ONLY);
  if (password) { const bad = badPassword(password); if (bad) return bad; }

  if (groupId) {
    const targetGroup = await prisma.group.findUnique({ where: { id: groupId }, select: { level: true } });
    if (!targetGroup || !canManageGroupLevel(result.groupLevel, targetGroup.level)) {
      return NextResponse.json({ error: "Cannot assign user to a group above your level" }, { status: 403 });
    }
  }

  // What happens to the login. A row with a login: only a server administrator changes its
  // email or password. A row without one (a shell): an email attaches an EXISTING login (any
  // users:edit administrator); a server administrator may instead create one with a password.
  const current = targetUser.loginId ? await getLogin(targetUser.loginId) : null;
  type Plan = { kind: "none" } | { kind: "attach"; loginId: string } | { kind: "create"; email: string; passwordHash: string };
  let plan: Plan = { kind: "none" };
  if (current) {
    if (email && email !== current.email && !result.isServerAdmin) return forbidden(SERVER_ADMIN_ONLY);
    if (email && email !== current.email) {
      const clash = await findLoginByEmail(email);
      if (clash) return NextResponse.json({ error: "Email already in use" }, { status: 409 });
    }
  } else if (email) {
    const existing = await findLoginByEmail(email);
    if (existing && password) return NextResponse.json({ error: "Email already in use" }, { status: 409 });
    if (existing) plan = { kind: "attach", loginId: existing.id };
    else if (password) plan = { kind: "create", email, passwordHash: await hash(password, 12) };
    else return NextResponse.json({ error: UNKNOWN_LOGIN }, { status: 400 });
  } else if (password || typeof isServerAdmin === "boolean") {
    return NextResponse.json({ error: "Set an email first: this row has no login" }, { status: 400 });
  }

  const data: Record<string, unknown> = {};
  if (name) data.name = name;
  if (groupId) data.groupId = groupId;
  if (typeof isActive === "boolean") data.isActive = isActive;

  // Gate 3 of activation: a row may only be enabled once its login has an email and a password.
  if (isActive === true) {
    const willHaveEmail = plan.kind === "create" || !!email || !!current?.email || (plan.kind === "attach");
    const attached = plan.kind === "attach" ? await getLogin(plan.loginId) : null;
    const willHavePassword = !!password || !!current?.passwordHash || !!attached?.passwordHash;
    if (!willHaveEmail || !willHavePassword) {
      return NextResponse.json({ error: "Set an email and password before activating this login" }, { status: 400 });
    }
  }

  // Admin-safety: a group/active change must not remove the last administrator of this schedule.
  if (groupId || typeof isActive === "boolean") {
    try {
      await assertUsersAdminSurvives({
        kind: "updateUser",
        userId: id,
        ...(groupId ? { groupId } : {}),
        ...(typeof isActive === "boolean" ? { isActive } : {}),
      });
    } catch (e) {
      if (e instanceof AdminGuardError) return NextResponse.json({ error: e.message }, { status: 409 });
      throw e;
    }
  }

  // A new login is made first (the row links to it), and removed again if the row save fails.
  // Every other directory change (email, password, server administration) waits until the row
  // save has committed, so a refused row change never leaves sign-in details already changed.
  let createdLoginId: string | null = null;
  try {
    if (plan.kind === "create") {
      const made = await createLogin(result.actor, { email: plan.email, name: name || "", passwordHash: plan.passwordHash });
      createdLoginId = made.id;
      data.loginId = made.id;
    } else if (plan.kind === "attach") {
      data.loginId = plan.loginId;
    }
  } catch (e) {
    if (isUniqueViolation(e)) return NextResponse.json({ error: "Email already in use" }, { status: 409 });
    throw e;
  }

  const linkStaffId = staffField.kind === "link" ? staffField.staffId : null;
  // Card #670: the authoritative check, under the users lock, in the row save's own transaction.
  const adminChange: UsersAdminChange | null = groupId || typeof isActive === "boolean"
    ? { kind: "updateUser", userId: id, ...(groupId ? { groupId } : {}), ...(typeof isActive === "boolean" ? { isActive } : {}) }
    : null;
  const saveRow = () => writeWithUsersAdminCheck(adminChange, async (tx) => {
    if (linkStaffId) {
      await assertLinkable(tx, linkStaffId, id);
      data.staffId = linkStaffId;
    }
    const updated = await tx.user.update({ where: { id }, data, select: USER_SELECT });
    if (staffField.kind !== "unlink") return { user: updated };
    // Rule 4: unlink AFTER the field update, so a shell that was just given a login in this
    // same save counts as a real login and is detached, not deleted.
    const action = await unlinkLogin(id, tx);
    if (action === "delete") return { deleted: true as const };
    return { user: await tx.user.findUniqueOrThrow({ where: { id }, select: USER_SELECT }) };
  });
  let out: Awaited<ReturnType<typeof saveRow>>;
  try {
    out = await saveRow();
  } catch (e) {
    if (createdLoginId) await deleteLogin(result.actor, createdLoginId).catch(() => {});
    if (e instanceof AdminGuardError || e instanceof ConcurrentChangeError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (isServerAdminGuardViolation(e)) return NextResponse.json({ error: SERVER_ADMIN_GUARD }, { status: 409 });
    if (isUniqueViolation(e) && !(isStaffIdUniqueViolation(e) && linkStaffId)) {
      return NextResponse.json({ error: "That login already has access to this schedule" }, { status: 409 });
    }
    const res = await linkConflictResponse(e, linkStaffId);
    if (res) return res;
    throw e;
  }

  // The row is saved. Now the login's own details (server administrators only, checked above).
  try {
    // All of them in ONE directory write (REVIEW #4055): one by one, changing your own email
    // ended the session the password change was then checked against.
    const target = current?.id ?? createdLoginId ?? (plan.kind === "attach" ? plan.loginId : null);
    const changes = {
      ...(current && email && email !== current.email ? { email } : {}),
      // Someone else's password set by an administrator must be replaced at their next sign-in.
      ...(current && password ? { password: { hash: await hash(password, 12), mustChange: mustChangeAfterAdminSet(current.id, result.loginId) } } : {}),
      ...(typeof isServerAdmin === "boolean" ? { isServerAdmin } : {}),
    };
    if (target && Object.keys(changes).length > 0) await adminUpdateLogin(result.actor, target, changes);
  } catch (e) {
    const why = e instanceof ServerAdminGuardError ? SERVER_ADMIN_GUARD : isUniqueViolation(e) ? "Email already in use" : null;
    if (why) return NextResponse.json({ error: `The other changes were saved, but not the sign-in details: ${why}` }, { status: 409 });
    throw e;
  }

  if ("deleted" in out) return NextResponse.json({ deleted: true, id });
  return NextResponse.json(toClientUser(out.user, out.user.loginId ? await getLogin(out.user.loginId) : null));
}

async function handleDELETE(req: NextRequest) {
  const result = await getSession("users:edit");
  if (result.error) return result.error;

  const { id } = await req.json();
  if (!id) return NextResponse.json({ error: "Missing id" }, { status: 400 });

  if (id === result.userId) {
    return NextResponse.json({ error: "Cannot delete your own account" }, { status: 400 });
  }

  const targetUser = await prisma.user.findUnique({
    where: { id },
    select: { staffId: true, loginId: true, group: { select: { level: true } } },
  });
  // Rule 5: a staff-linked login can't be deleted here — unlink it first (or use Reset).
  if (targetUser?.staffId) {
    return NextResponse.json(
      { error: "This login is linked to a staff member and can't be deleted. Unlink it first, or use Reset." },
      { status: 400 },
    );
  }
  if (targetUser && !canManageGroupLevel(result.groupLevel, targetUser.group.level)) {
    return NextResponse.json({ error: "Cannot delete a user above your group level" }, { status: 403 });
  }

  // Admin-safety: never delete the last administrator who can manage users.
  try {
    await assertUsersAdminSurvives({ kind: "deleteUser", userId: id });
  } catch (e) {
    if (e instanceof AdminGuardError) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }

  // Delete the user's PRIVATE saved graph views too. The FK uses onDelete: SetNull,
  // which keeps their SHARED views as department-owned (ownerId = null) but would leave
  // private views (isShared = false) invisible to everyone — dead rows. Remove them, in the
  // same transaction as the row: a deletion the database refuses (card #612: it would leave no
  // server administrator who can sign in) must keep them.
  try {
    await writeWithUsersAdminCheck({ kind: "deleteUser", userId: id }, async (tx) => {
      await tx.savedGraphView.deleteMany({ where: { ownerId: id, isShared: false } });
      await tx.savedQuestion.deleteMany({ where: { ownerId: id, isShared: false } }); // card #367: same rule
      await tx.user.delete({ where: { id } });
    });
  } catch (e) {
    if (e instanceof AdminGuardError || e instanceof ConcurrentChangeError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (isServerAdminGuardViolation(e)) return NextResponse.json({ error: SERVER_ADMIN_GUARD }, { status: 409 });
    throw e;
  }

  // Card #612 S2: the row was this schedule's access. The login itself goes too only when a
  // server administrator deletes its last access anywhere (never a server administrator's own).
  if (targetUser?.loginId && result.isServerAdmin) {
    const login = await getLogin(targetUser.loginId);
    if (login && !login.isServerAdmin && (await loginReach(login.id)).length === 0) {
      await deleteLogin(result.actor, login.id).catch((e) => console.error(`[users] login ${login.id} kept: ${e instanceof Error ? e.message : String(e)}`));
    }
  }
  return NextResponse.json({ ok: true });
}

export const GET = gated(handleGET);
export const POST = gated(handlePOST);
export const PUT = gated(handlePUT);
export const DELETE = gated(handleDELETE);
