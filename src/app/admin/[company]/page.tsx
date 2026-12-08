import { notFound, redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { strandedLogins } from "@/lib/directory/delete";
import { resolveAdminAddress } from "@/lib/directory/admin-address";
import { NavHeader } from "../../nav-header";
import { loadManaged } from "../load";
import { CompanyView } from "./company-view";
import { listCompanyMoves } from "@/lib/directory/company-moves";
import { listOtherServers } from "@/lib/directory/other-servers";

export const dynamic = "force-dynamic";

// Card #719: a company's page. Card #733: by the company's web address (/admin/<company>); an old
// address forwards to the current one, only for a company this login manages.
export default async function Company({ params }: { params: Promise<{ company: string }> }) {
  const { company: param } = await params;
  const { loginId, isServerAdmin, o } = await loadManaged(await getDirectorySession());
  const found = await resolveAdminAddress(o, param);
  if (found.kind === "redirect") redirect(found.to);
  if (found.kind !== "found") notFound();
  const company = found.company;
  const schedules = o.schedules.filter((s) => s.companyId === company.id)
    .map((s) => ({ id: s.id, slug: s.slug, name: s.name, people: s.access.filter((a) => a.isActive).length }));
  const admins = o.admins.filter((a) => a.companyId === company.id).map(({ loginId, email, name }) => ({ loginId, email, name }));
  // Card #719 2a: only a server administrator deletes a company, and never the one that holds the
  // server's first schedule. The box lists who would be left with no schedule to open.
  const canDelete = isServerAdmin && company.id !== o.firstCompanyId;
  const stranded = canDelete && schedules.length ? (await strandedLogins(schedules.map((s) => s.id))).map((p) => ({ ...p, you: p.loginId === loginId })) : [];
  // Card #613 3a: the company's move, and (server administrators) the other servers it can move to.
  const m = (await listCompanyMoves()).get(company.id);
  const move = m ? { toName: m.toName, toAddress: m.toAddress, frozenAt: m.frozenAt.toISOString(), updatedAt: m.updatedAt.toISOString(), switched: m.switched,
    toCompanySlug: m.toCompanySlug, movedAt: m.movedAt ? m.movedAt.toISOString() : null } : null;
  const servers = isServerAdmin ? (await listOtherServers()).map(({ id, name, address }) => ({ id, name, address })) : [];
  return (
    <>
      <NavHeader admin={true} />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6">
        <CompanyView isServerAdmin={isServerAdmin} company={company} admins={admins} schedules={schedules}
          canDelete={canDelete} holdsFirstSchedule={company.id === o.firstCompanyId} stranded={stranded} move={move} servers={servers} />
      </main>
    </>
  );
}
