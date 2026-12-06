import { notFound } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { NavHeader } from "../../nav-header";
import { loadManaged } from "../load";
import { CompaniesView } from "../companies-view";

export const dynamic = "force-dynamic";

// Card #733: Server maintenance (server administrators only): import a company, rebuild from a
// logins backup and its unfinished schedules, and the Erased list. Moved here from the companies page.
export default async function ServerMaintenance() {
  const { isServerAdmin, o } = await loadManaged(await getDirectorySession());
  if (!isServerAdmin) notFound();
  return (
    <>
      <NavHeader admin={true} />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6" data-manage-page>
        <CompaniesView view="server" isServerAdmin companies={[]} rebuilding={o.rebuilding} erased={o.erased} />
      </main>
    </>
  );
}
