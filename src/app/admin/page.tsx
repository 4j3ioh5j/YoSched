import { redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { thisServer } from "@/lib/directory/server-overview";
import { publicAddress } from "@/lib/public-address";
import { NavHeader } from "../nav-header";
import { loadManaged } from "./load";
import { CompaniesView } from "./companies-view";
import { adminHref } from "./admin-path";
import { companyCounts, thisServerRow } from "./list-rows";

export const dynamic = "force-dynamic";

// Card #719: the companies page (server and company administrators). Card #733: at /admin, with a
// Server maintenance button (server administrators) that opens /admin/server. Card #613: the Admin home,
// with a Servers section (server administrators only; the server's own data is read only for them) above
// the Companies section.
export default async function Admin() {
  const { isServerAdmin, o } = await loadManaged(await getDirectorySession());
  // A company administrator with one company has nothing to choose: straight to its page.
  if (!isServerAdmin && o.companies.length === 1) redirect(adminHref(o.companies[0].slug));
  const servers = isServerAdmin ? [thisServerRow(await thisServer(), publicAddress()?.siteUrl ?? null, o.companies.length)] : [];
  return (
    <>
      <NavHeader admin={true} />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6" data-manage-page>
        <CompaniesView view="admin" isServerAdmin={isServerAdmin} servers={servers} companies={companyCounts(o)} rebuilding={[]}
          deleted={isServerAdmin ? o.deleted : []} />
      </main>
    </>
  );
}
