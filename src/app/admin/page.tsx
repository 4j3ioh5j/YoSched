import { redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { thisServer } from "@/lib/directory/server-overview";
import { publicAddress } from "@/lib/public-address";
import { NavHeader } from "../nav-header";
import { loadManaged } from "./load";
import { CompaniesView } from "./companies-view";
import { adminHref } from "./admin-path";
import { companyCounts, otherServerRows, thisServerRow } from "./list-rows";
import { listOtherServers } from "@/lib/directory/other-servers";
import { listCompanyMoves } from "@/lib/directory/company-moves";
import { autoBackupNotices } from "@/lib/backup/auto-notices";
import { AutoBackupNotices } from "./auto-backup-notices";

export const dynamic = "force-dynamic";

// Card #719: the companies page (server and company administrators). Card #733: at /admin, with a
// Server maintenance button (server administrators) that opens /admin/server. Card #613: the Admin home,
// with a Servers section (server administrators only; the server's own data is read only for them) above
// the Companies section. Card #796 S5b: the automatic backup notices above both.
export default async function Admin() {
  const { isServerAdmin, o } = await loadManaged(await getDirectorySession());
  // A company administrator with one company has nothing to choose: straight to its page.
  if (!isServerAdmin && o.companies.length === 1) redirect(adminHref(o.companies[0].slug));
  // Card #796 S5b: automatic backups waiting for the server's key, and (server administrators) the schedules off
  // with nobody's choice, each with Turn on.
  const notices = await autoBackupNotices();
  // Card #613 slice 2: this server first, then the other servers added here (by name), each opening at its own address.
  const servers = isServerAdmin
    ? [thisServerRow(await thisServer(), publicAddress()?.siteUrl ?? null, o.companies.length), ...otherServerRows(await listOtherServers())]
    : [];
  return (
    <>
      <NavHeader admin={true} />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6" data-manage-page>
        <AutoBackupNotices notices={isServerAdmin ? notices : { ...notices, off: [] }} isServerAdmin={isServerAdmin} />
        <CompaniesView view="admin" isServerAdmin={isServerAdmin} servers={servers} companies={companyCounts(o, new Set((await listCompanyMoves()).keys()))} rebuilding={[]}
          deleted={isServerAdmin ? o.deleted : []} />
      </main>
    </>
  );
}
