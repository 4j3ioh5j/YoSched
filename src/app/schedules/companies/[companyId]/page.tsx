import { notFound } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { NavHeader } from "../../../nav-header";
import { loadManaged } from "../load";
import { CompanyView } from "./company-view";

export const dynamic = "force-dynamic";

// Card #719: a company's page, by the company's id (a rename never sends it elsewhere).
export default async function Company({ params }: { params: Promise<{ companyId: string }> }) {
  const { companyId } = await params;
  const { isServerAdmin, o } = await loadManaged(await getDirectorySession());
  const company = o.companies.find((c) => c.id === companyId);
  if (!company) notFound();
  const schedules = o.schedules.filter((s) => s.companyId === company.id)
    .map((s) => ({ id: s.id, slug: s.slug, name: s.name, people: s.access.filter((a) => a.isActive).length }));
  const admins = o.admins.filter((a) => a.companyId === company.id).map(({ loginId, email, name }) => ({ loginId, email, name }));
  return (
    <>
      <NavHeader />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6">
        <CompanyView isServerAdmin={isServerAdmin} company={company} admins={admins} schedules={schedules} />
      </main>
    </>
  );
}
