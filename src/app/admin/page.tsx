import { redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { NavHeader } from "../nav-header";
import { loadManaged } from "./load";
import { CompaniesView } from "./companies-view";
import { adminHref } from "./parts";

export const dynamic = "force-dynamic";

// Card #719: the companies page (server and company administrators). Card #733: at /admin, with a
// Server maintenance button (server administrators) that opens /admin/server.
export default async function Admin() {
  const { isServerAdmin, o } = await loadManaged(await getDirectorySession());
  // A company administrator with one company has nothing to choose: straight to its page.
  if (!isServerAdmin && o.companies.length === 1) redirect(adminHref(o.companies[0].slug));
  const rows = o.companies.map((c) => ({ ...c, schedules: o.schedules.filter((s) => s.companyId === c.id).length, admins: o.admins.filter((a) => a.companyId === c.id).length }));
  return (
    <>
      <NavHeader admin={true} />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6" data-manage-page>
        <CompaniesView view="admin" isServerAdmin={isServerAdmin} companies={rows} rebuilding={[]}
          deleted={isServerAdmin ? o.deleted : []} />
      </main>
    </>
  );
}
