import { redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { manageOverview } from "@/lib/directory/manage-overview";
import { NavHeader } from "../../nav-header";
import { ManageAccess } from "./manage-access";

export const dynamic = "force-dynamic";

// Card #612 S4: the manage-access page, for server administrators and company administrators.
// Companies (a server administrator makes them and names their administrators) and, per schedule
// of the companies the login manages, who has access: grant (by email, into a group) or revoke.
export default async function Manage() {
  const r = await getDirectorySession();
  if (r.error) redirect(r.mustChangePassword || r.mustSetUpTotp ? "/account" : "/login?relogin=1");
  const o = await manageOverview(r.loginId, { serverAdmin: r.isServerAdmin });
  if (!o.companies.length) redirect("/go");
  return (
    <>
      <NavHeader />
      <main className="max-w-3xl mx-auto mt-12 px-6 space-y-6" data-manage-page>
        <h1 className="text-xl font-semibold text-slate-100">Companies and access</h1>
        <ManageAccess isServerAdmin={r.isServerAdmin} overview={o} />
      </main>
    </>
  );
}
