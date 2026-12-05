import { randomInt } from "node:crypto";
import { NextResponse } from "next/server";
import { hash } from "bcryptjs";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { findLoginByEmail, createLogin, deleteLogin } from "@/lib/directory/logins";
import { changeAccess, logLoginCreated, AccessError } from "@/lib/directory/access";
import { canManageCompany, NotCompanyAdminError, UnknownLoginError } from "@/lib/directory/company-admin";
import { dirPrisma } from "@/lib/directory/client";
import { AdminGuardError } from "@/lib/user-lifecycle";
import { generatePassword } from "@/lib/generate-password";
import { SCHEDULE_DELETED } from "@/lib/directory/deleted-errors";

// Card #612 S4: the manage-access page gives or takes away a login's access to one schedule. A server
// administrator or an administrator of the schedule's company. Sign-in details are never changed
// here; only a server administrator may make a NEW login (by email), with a temporary password shown
// once, which the person replaces at first sign-in.

async function handlePOST(req: Request) {
  const r = await getDirectorySession();
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { scheduleId?: unknown; action?: unknown; email?: unknown; name?: unknown; groupId?: unknown } | null;
  const scheduleId = typeof body?.scheduleId === "string" ? body.scheduleId : "";
  const action = body?.action === "grant" || body?.action === "revoke" ? body.action : null;
  const email = typeof body?.email === "string" ? body.email.trim() : ""; // as sign-in matches it: never lowercased (S4 r1)
  if (!scheduleId || !action || !email) return NextResponse.json({ error: "Choose a schedule, an action and a login." }, { status: 400 });
  const schedule = await dirPrisma().schedule.findUnique({ where: { id: scheduleId }, select: { companyId: true, status: true, deletedAt: true, company: { select: { deletedAt: true } } } });
  if (!schedule || schedule.status !== "ready") return NextResponse.json({ error: "No such schedule." }, { status: 404 });
  // Card #719 (checked again in changeAccess, under the schedule's gate and lock).
  if (schedule.deletedAt || schedule.company?.deletedAt) return NextResponse.json({ error: SCHEDULE_DELETED }, { status: 410 });
  if (!(await canManageCompany(r.actor.loginId, schedule.companyId))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  let login = await findLoginByEmail(email);
  let made: { loginId: string; password: string } | null = null;
  if (!login) {
    if (action === "revoke") return NextResponse.json({ error: "That login has no access to this schedule." }, { status: 404 });
    if (!r.isServerAdmin) return NextResponse.json({ error: new UnknownLoginError().message }, { status: 409 });
    const name = typeof body?.name === "string" ? body.name.trim() : "";
    if (!name || name.length > 100) return NextResponse.json({ error: "Give the new login a name." }, { status: 400 });
    const password = generatePassword(randomInt);
    login = await createLogin(r.actor, { email, name, passwordHash: await hash(password, 12) });
    made = { loginId: login.id, password };
  }
  try {
    const done = await changeAccess(r.actor, { scheduleId, action, targetLoginId: login.id, groupId: typeof body?.groupId === "string" ? body.groupId : undefined });
    if (made) await logLoginCreated(r.actor.loginId, scheduleId, made.loginId);
    return NextResponse.json({ ok: true, userId: done.userId, ...(made ? { temporaryPassword: made.password } : {}) });
  } catch (e) {
    if (made) await deleteLogin(r.actor, made.loginId).catch(() => {}); // the grant failed: no login left behind
    if (e instanceof AccessError) return NextResponse.json({ error: e.message }, { status: e.status });
    if (e instanceof AdminGuardError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof NotCompanyAdminError) return NextResponse.json({ error: e.message }, { status: 403 });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
