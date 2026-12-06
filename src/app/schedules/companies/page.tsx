import { redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { NavHeader } from "../../nav-header";
import { loadManaged } from "./load";
import { CompaniesView } from "./companies-view";

export const dynamic = "force-dynamic";

// Card #719: the companies page (server and company administrators).
export default async function Companies() {
  const { isServerAdmin, o } = await loadManaged(await getDirectorySession());
  // A company administrator with one company has nothing to choose: straight to its page.
  if (!isServerAdmin && o.companies.length === 1) redirect(`/schedules/companies/${encodeURIComponent(o.companies[0].id)}`);
  const rows = o.companies.map((c) => ({ ...c, schedules: o.schedules.filter((s) => s.companyId === c.id).length, admins: o.admins.filter((a) => a.companyId === c.id).length }));
  return (
    <>
      <NavHeader />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6" data-manage-page>
        <CompaniesView isServerAdmin={isServerAdmin} companies={rows} rebuilding={isServerAdmin ? o.rebuilding : []}
          deleted={isServerAdmin ? o.deleted : []} erased={isServerAdmin ? o.erased : []} />
      </main>
    </>
  );
}
