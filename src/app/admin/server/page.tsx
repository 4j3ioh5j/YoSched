import { notFound } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { thisServer } from "@/lib/directory/server-overview";
import { NavHeader } from "../../nav-header";
import { loadManaged } from "../load";
import { CompaniesView } from "../companies-view";
import { ServerSettings } from "./server-settings";
import { ServerHeader } from "./server-header";
import { publicAddress } from "@/lib/public-address";

export const dynamic = "force-dynamic";

// Card #733: Server maintenance (server administrators only): import a company, rebuild from a
// logins backup and its unfinished schedules, and the Erased list. Moved here from the companies page.
// Card #753 slice A: also the server's own settings, tied to no company or schedule: its name and id, the
// sign-in rules, its automatic backup and its backup file (moved here from a schedule's Settings).
// Card #753 slice G: and its public address, read here on the server (the install value).
// Card #613: this server's own page (Admin › Servers › name): its header first (name, address, id, counts,
// server administrators), read only after the server-administrator check.
export default async function ServerMaintenance() {
  const { loginId, isServerAdmin, o } = await loadManaged(await getDirectorySession());
  if (!isServerAdmin) notFound();
  const address = publicAddress()?.siteUrl ?? null;
  return (
    <>
      <NavHeader admin={true} />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6" data-manage-page>
        <ServerHeader server={await thisServer()} address={address} companies={o.companies.length} schedules={o.schedules.length} me={loginId} />
        <div className="mt-8" />
        <ServerSettings publicAddress={address} />
        <div className="mt-8" />
        <CompaniesView view="server" isServerAdmin companies={[]} rebuilding={o.rebuilding} erased={o.erased} />
      </main>
    </>
  );
}
