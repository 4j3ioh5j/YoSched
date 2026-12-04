import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth-guard";
import { assertUsersAdminSurvives, AdminGuardError, ConcurrentChangeError, writeWithUsersAdminCheck } from "@/lib/user-lifecycle";
import { USER_SELECT, toClientUser } from "@/lib/user-view";
import { canManageGroupLevel } from "@/lib/permissions";
import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { isServerAdminGuardViolation, SERVER_ADMIN_GUARD } from "@/lib/directory/logins";

// Reset a STAFF-LINKED login back to a bare, disabled shell. Card #612 S2: the row is DETACHED
// from its login (disabled, no login) and the login itself is untouched: it may have access to
// other schedules, and only a server administrator manages sign-in details (decision #87).
// The row + its staff link are kept (the staff member stays in the system).
// This is the only "removal" action allowed for staff logins — they can't be deleted
// from /users (see DELETE in ../route.ts); deletion happens only via the staff lifecycle.
async function handlePOST(req: NextRequest) {
  const result = await getSession("users:edit");
  if (result.error) return result.error;

  const { id } = await req.json();
  if (!id) return NextResponse.json({ error: "Missing id" }, { status: 400 });

  const target = await prisma.user.findUnique({
    where: { id },
    select: { staffId: true, group: { select: { level: true } } },
  });
  if (!target) return NextResponse.json({ error: "User not found" }, { status: 404 });
  if (!target.staffId) {
    return NextResponse.json({ error: "Reset is only for staff-linked logins" }, { status: 400 });
  }
  if (!canManageGroupLevel(result.groupLevel, target.group.level)) {
    return NextResponse.json({ error: "Cannot reset a user above your group level" }, { status: 403 });
  }

  // Admin-safety: a reset disables the login, so it must not remove the last administrator.
  try {
    await assertUsersAdminSurvives({ kind: "updateUser", userId: id, isActive: false });
  } catch (e) {
    if (e instanceof AdminGuardError) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }

  // Card #670: the authoritative check, under the users lock, in the write's own transaction.
  let user;
  try {
    user = await writeWithUsersAdminCheck({ kind: "updateUser", userId: id, isActive: false }, (tx) => tx.user.update({
      where: { id },
      data: { isActive: false, loginId: null },
      select: USER_SELECT,
    }));
  } catch (e) {
    if (e instanceof AdminGuardError || e instanceof ConcurrentChangeError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (isServerAdminGuardViolation(e)) return NextResponse.json({ error: SERVER_ADMIN_GUARD }, { status: 409 });
    throw e;
  }
  return NextResponse.json(toClientUser(user, null));
}

export const POST = gated(handlePOST);
