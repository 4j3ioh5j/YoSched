import { prisma } from "@/lib/prisma";
import { getSession, isTotpRequired } from "@/lib/auth-guard";
import { NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { getLogins } from "@/lib/directory/logins";

/** Active logins of this schedule that have not set up two-factor sign-in (card #612 S2: from the directory). */
async function countActiveWithoutTotp(): Promise<number> {
  const rows = await prisma.user.findMany({ where: { isActive: true, loginId: { not: null } }, select: { loginId: true } });
  const logins = await getLogins(rows.map((r) => r.loginId!));
  return rows.filter((r) => !logins.get(r.loginId!)?.totpEnabled).length;
}

// Card #319: "Require two-factor sign-in for every login". When on, a login without two-factor
// can only set it up after signing in. Card #612 S3a: a server security setting now; this GET
// reads it from the directory for the Users page's notice (with this schedule's pending count).

async function handleGET() {
  const { error } = await getSession("users:view");
  if (error) return error;
  const [requireTotp, pendingLogins] = await Promise.all([
    isTotpRequired(),
    countActiveWithoutTotp(),
  ]);
  return NextResponse.json({ requireTotp, pendingLogins });
}

/** Card #612 S3a (r3 R2): the switch moved to the server security settings (a server
 *  administrator's, /api/dir/security-settings). An old browser bundle that still sends it
 *  changes nothing. */
async function handlePUT() {
  return NextResponse.json({ error: "This setting moved to server security settings. Reload the page." }, { status: 410 });
}

export const GET = gated(handleGET);
export const PUT = gated(handlePUT);
