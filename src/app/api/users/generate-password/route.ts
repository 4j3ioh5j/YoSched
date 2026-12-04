import { randomInt } from "node:crypto";
import { hash } from "bcryptjs";
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth-guard";
import { canManageGroupLevel } from "@/lib/permissions";
import { generatePassword } from "@/lib/generate-password";
import { gated } from "@/lib/write-gate";
import { getLogin, adminSetPassword } from "@/lib/directory/logins";

// POST {id}: give an existing login a fresh one-time password (Admin / Super User). The
// password is returned ONCE in the response (never stored in clear, never logged); the
// person must replace it at their next sign-in. Doesn't change whether the login is
// active — that stays a separate, explicit step.
async function handlePOST(req: NextRequest) {
  const result = await getSession("users:edit");
  if (result.error) return result.error;

  const body = await req.json().catch(() => null);
  const id = body && typeof body.id === "string" ? body.id : "";
  if (!id) return NextResponse.json({ error: "Missing id" }, { status: 400 });
  if (id === result.userId) {
    return NextResponse.json({ error: "Change your own password on your Account page" }, { status: 400 });
  }

  // Owner decision #87 (card #612 S2): only a server administrator sets someone's password.
  if (!result.isServerAdmin) return NextResponse.json({ error: "Only a server administrator can set a password" }, { status: 403 });
  const target = await prisma.user.findUnique({ where: { id }, select: { loginId: true, group: { select: { level: true } } } });
  if (!target) return NextResponse.json({ error: "User not found" }, { status: 404 });
  const login = target.loginId ? await getLogin(target.loginId) : null;
  if (!login) return NextResponse.json({ error: "This row has no login yet: set its email first" }, { status: 400 });
  if (!canManageGroupLevel(result.groupLevel, target.group.level)) {
    return NextResponse.json({ error: "Cannot edit a user above your group level" }, { status: 403 });
  }

  const password = generatePassword(randomInt);
  const passwordHash = await hash(password, 12);
  // A fresh password also lifts a lockout from failed attempts on the old one.
  await adminSetPassword(result.actor, login.id, passwordHash, true); // card #319: ends its sessions

  return NextResponse.json(
    { password, hasEmail: !!login.email },
    { headers: { "Cache-Control": "no-store, private", Pragma: "no-cache" } },
  );
}

export const POST = gated(handlePOST);
