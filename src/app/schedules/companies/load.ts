import { redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { manageOverview } from "@/lib/directory/manage-overview";

// Card #719: what every companies page reads first: the signed-in login and what it manages (the
// same read the card #612 manage-access page used, so no authority moves). Every change still goes
// through the /api/dir routes, which check again.
export async function loadManaged(r: Awaited<ReturnType<typeof getDirectorySession>>) {
  if (r.error) redirect(r.mustChangePassword || r.mustSetUpTotp ? "/account" : "/login?relogin=1");
  const o = await manageOverview(r.loginId, { serverAdmin: r.isServerAdmin });
  // A server administrator with no company yet still gets the page (New company, server tools); /go
  // sends a server administrator here, so redirecting back would loop.
  if (!o.companies.length && !r.isServerAdmin) redirect("/go");
  return { loginId: r.loginId as string, isServerAdmin: !!r.isServerAdmin, o };
}
