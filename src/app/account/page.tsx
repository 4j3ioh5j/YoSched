import { auth } from "@/lib/auth";
import { getSession, isTotpRequired } from "@/lib/auth-guard";
import { prisma } from "@/lib/prisma";
import { redirect } from "next/navigation";
import { NavHeader } from "../nav-header";
import { AccountPage } from "./account-page";
import { getLogin } from "@/lib/directory/logins";

export const dynamic = "force-dynamic";

export default async function Page() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  // Card #319: the same checks as every API (a revoked session signs in again), with the two
  // exemptions this page exists for: changing the password and setting up two-factor.
  const { error, userId, loginId } = await getSession(undefined, { allowPendingPasswordChange: true, allowPendingTotpSetup: true });
  if (error) redirect("/login?relogin=1");

  // Card #612 S2: sign-in details from the directory login, name and group from this schedule.
  const [row, login] = await Promise.all([
    prisma.user.findUnique({ where: { id: userId }, select: { id: true, name: true, group: { select: { name: true } } } }),
    getLogin(loginId),
  ]);
  if (!row || !login) redirect("/login");
  const user = { ...row, email: login.email, totpEnabled: login.totpEnabled, mustChangePassword: login.mustChangePassword };

  return (
    <>
      <NavHeader />
      <AccountPage
        user={{ ...user, groupName: user.group?.name }}
        // The DB decides whether a change is pending; the token's copy can be stale either way.
        mustChangePassword={user.mustChangePassword}
        tokenSaysPending={(session.user as { mustChangePassword?: boolean }).mustChangePassword === true}
        totpRequired={await isTotpRequired()}
      />
    </>
  );
}
