import { notFound } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { strandedLogins } from "@/lib/directory/delete";
import { NavHeader } from "../../../nav-header";
import { loadManaged } from "../load";
import { CompanyView } from "./company-view";

export const dynamic = "force-dynamic";

// Card #719: a company's page, by the company's id (a rename never sends it elsewhere).
export default async function Company({ params }: { params: Promise<{ companyId: string }> }) {
  const { companyId } = await params;
  const { loginId, isServerAdmin, o } = await loadManaged(await getDirectorySession());
  const company = o.companies.find((c) => c.id === companyId);
  if (!company) notFound();
  const schedules = o.schedules.filter((s) => s.companyId === company.id)
    .map((s) => ({ id: s.id, slug: s.slug, name: s.name, people: s.access.filter((a) => a.isActive).length }));
  const admins = o.admins.filter((a) => a.companyId === company.id).map(({ loginId, email, name }) => ({ loginId, email, name }));
  // Card #719 2a: only a server administrator deletes a company, and never the one that holds the
  // server's first schedule. The box lists who would be left with no schedule to open.
  const canDelete = isServerAdmin && company.id !== o.firstCompanyId;
  const stranded = canDelete && schedules.length ? (await strandedLogins(schedules.map((s) => s.id))).map((p) => ({ ...p, you: p.loginId === loginId })) : [];
  return (
    <>
      <NavHeader />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6">
        <CompanyView isServerAdmin={isServerAdmin} company={company} admins={admins} schedules={schedules}
          canDelete={canDelete} holdsFirstSchedule={company.id === o.firstCompanyId} stranded={stranded} />
      </main>
    </>
  );
}
