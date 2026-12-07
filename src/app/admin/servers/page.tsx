import { notFound } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { thisServer } from "@/lib/directory/server-overview";
import { publicAddress } from "@/lib/public-address";
import { NavHeader } from "../../nav-header";
import { loadManaged } from "../load";
import { ADMIN_PATH } from "../admin-path";
import { thisServerRow } from "../list-rows";
import { Crumbs, LinkList } from "../parts";

export const dynamic = "force-dynamic";

// Card #613: All servers (server administrators only; not found for anyone else, before any server data
// is read). This server only until other servers can be added (slice 2).
export default async function AllServers() {
  const { isServerAdmin, o } = await loadManaged(await getDirectorySession());
  if (!isServerAdmin) notFound();
  const rows = [thisServerRow(await thisServer(), publicAddress()?.siteUrl ?? null, o.companies.length)];
  return (
    <>
      <NavHeader admin={true} />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6" data-manage-page data-all-servers="">
        <Crumbs items={[{ label: "Admin", href: ADMIN_PATH }, { label: "Servers" }]} />
        <h1 className="text-2xl font-semibold text-slate-100">Servers</h1>
        <p className="mt-1 mb-6 text-sm text-slate-400">Click a server to see its page.</p>
        <LinkList rows={rows} empty="No servers." />
      </main>
    </>
  );
}
