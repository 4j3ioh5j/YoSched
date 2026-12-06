import { auth } from "@/lib/auth";
import { getDirectorySession, isTotpRequired } from "@/lib/auth-guard";
import { redirect } from "next/navigation";
import { NavHeader } from "../nav-header";
import { showsAdminLink } from "@/lib/directory/admin-link";
import { AccountPage } from "./account-page";

export const dynamic = "force-dynamic";

export default async function Page() {
  const session = await auth();
  if (!session?.user) redirect("/login");
  // Card #319: the same checks as every API (a revoked session signs in again), with the two
  // exemptions this page exists for: changing the password and setting up two-factor.
  // Card #612 S3a: a directory page. The login alone; no schedule, so no group.
  const result = await getDirectorySession({ allowPendingPasswordChange: true, allowPendingTotpSetup: true });
  if (result.error) redirect("/login?relogin=1");
  const login = result.login;
  // Card #733: the menu's Admin link (not while a password change is pending: the Admin pages send it back here).
  const admin = !login.mustChangePassword && await showsAdminLink(login.id, result.isServerAdmin);
  const user = { id: login.id, name: login.name, email: login.email, totpEnabled: login.totpEnabled, mustChangePassword: login.mustChangePassword };

  return (
    <>
      <NavHeader admin={admin} />
      <AccountPage
        user={{ ...user, groupName: undefined }}
        // The DB decides whether a change is pending; the token's copy can be stale either way.
        mustChangePassword={user.mustChangePassword}
        tokenSaysPending={(session.user as { mustChangePassword?: boolean }).mustChangePassword === true}
        totpRequired={await isTotpRequired()}
      />
    </>
  );
}
