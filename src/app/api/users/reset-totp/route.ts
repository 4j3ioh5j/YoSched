import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth-guard";
import { canManageGroupLevel } from "@/lib/permissions";
import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { adminResetTotp } from "@/lib/directory/logins";

async function handlePOST(req: NextRequest) {
  const result = await getSession("users:edit");
  if (result.error) return result.error;

  const { userId } = await req.json();
  if (!userId) return NextResponse.json({ error: "Missing userId" }, { status: 400 });

  // Owner decision #87 (card #612 S2): only a server administrator resets someone's two-factor sign-in.
  if (!result.isServerAdmin) return NextResponse.json({ error: "Only a server administrator can reset two-factor sign-in" }, { status: 403 });
  const targetUser = await prisma.user.findUnique({
    where: { id: userId },
    select: { loginId: true, group: { select: { level: true } } },
  });
  if (!targetUser?.loginId) return NextResponse.json({ error: "User not found" }, { status: 404 });
  if (targetUser && !canManageGroupLevel(result.groupLevel, targetUser.group.level)) {
    return NextResponse.json({ error: "Cannot reset TOTP for a user above your group level" }, { status: 403 });
  }

  await adminResetTotp(result.actor, targetUser.loginId); // card #319: ends its sessions and trusted devices

  return NextResponse.json({ ok: true });
}

export const POST = gated(handlePOST);
