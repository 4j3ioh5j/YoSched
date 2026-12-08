import { getDirectorySession } from "@/lib/auth-guard";
import { NavHeader } from "../../nav-header";
import { loadManaged } from "../load";
import { ADMIN_PATH } from "../admin-path";
import { companyCounts, companyRows } from "../list-rows";
import { listCompanyMoves } from "@/lib/directory/company-moves";
import { Crumbs, LinkList } from "../parts";

export const dynamic = "force-dynamic";

// Card #613: All companies: every company this login manages (a server administrator: all of them), the
// same rows as the Admin home's list, with no limit.
export default async function AllCompanies() {
  const { o } = await loadManaged(await getDirectorySession());
  return (
    <>
      <NavHeader admin={true} />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6" data-manage-page data-all-companies="">
        <Crumbs items={[{ label: "Admin", href: ADMIN_PATH }, { label: "Companies" }]} />
        <h1 className="text-2xl font-semibold text-slate-100">Companies</h1>
        <p className="mt-1 mb-6 text-sm text-slate-400">Click a company to see its schedules.</p>
        <LinkList rows={companyRows(companyCounts(o, new Set((await listCompanyMoves()).keys())))} empty="No companies yet." />
      </main>
    </>
  );
}
