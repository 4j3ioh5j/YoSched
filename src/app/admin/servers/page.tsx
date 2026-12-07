import { notFound } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { thisServer } from "@/lib/directory/server-overview";
import { listOtherServers } from "@/lib/directory/other-servers";
import { publicAddress } from "@/lib/public-address";
import { NavHeader } from "../../nav-header";
import { loadManaged } from "../load";
import { ADMIN_PATH } from "../admin-path";
import { otherServerViews, thisServerRow } from "../list-rows";
import { Crumbs, LinkList } from "../parts";
import { OTHER_SERVERS_HELP, OtherServersEditor } from "../other-servers";

export const dynamic = "force-dynamic";

// Card #613: All servers (server administrators only; not found for anyone else, before any server data
// is read). Slice 2: this server, then the other servers added here, each with Open, Edit and Remove, and Add server.
export default async function AllServers() {
  const { isServerAdmin, o } = await loadManaged(await getDirectorySession());
  if (!isServerAdmin) notFound();
  const [me, others] = await Promise.all([thisServer(), listOtherServers()]);
  const rows = [thisServerRow(me, publicAddress()?.siteUrl ?? null, o.companies.length)];
  return (
    <>
      <NavHeader admin={true} />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6" data-manage-page data-all-servers="">
        <Crumbs items={[{ label: "Admin", href: ADMIN_PATH }, { label: "Servers" }]} />
        <h1 className="text-2xl font-semibold text-slate-100">Servers</h1>
        <p className="mt-1 mb-6 text-sm text-slate-400">Click this server to see its page. {OTHER_SERVERS_HELP}</p>
        <LinkList rows={rows} empty="No servers." />
        <h2 className="mt-10 mb-3 text-lg font-semibold text-slate-100">Other servers ({others.length})</h2>
        <OtherServersEditor servers={otherServerViews(others)} />
      </main>
    </>
  );
}
