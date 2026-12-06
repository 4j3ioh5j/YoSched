import { redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { schedulesForLogin } from "@/lib/directory/logins";
import { safeGoTarget } from "@/lib/address";
import { BASE_PATH } from "@/lib/base-path";
import { NavHeader } from "../nav-header";
import { managedCompanies } from "@/lib/directory/company-admin";
import { showsAdminLink } from "@/lib/directory/admin-link";

export const dynamic = "force-dynamic";

// Card #612 S3a: the schedules this login may open. Each link is a full page load into that
// schedule's address (the browser's stored state and providers belong to one schedule).
export default async function Schedules({ searchParams }: { searchParams: Promise<{ to?: string | string[] }> }) {
  const r = await getDirectorySession();
  if (r.error) redirect(r.mustChangePassword || r.mustSetUpTotp ? "/account" : "/login?relogin=1");
  const sp = await searchParams;
  const to = safeGoTarget(Array.isArray(sp.to) ? sp.to[0] : sp.to);
  const mine = await schedulesForLogin(r.loginId);
  // Card #612 S4 / #719: server and company administrators also reach the Admin pages (where
  // schedules are made, copied, renamed and given access to). Card #733: through the menu's Admin link.
  const companies = await managedCompanies(r.loginId);
  const admin = await showsAdminLink(r.loginId, r.isServerAdmin);
  if (!mine.length && !companies.length) redirect("/go");
  const several = new Set(mine.map((s) => s.companySlug)).size > 1;
  return (
    <>
      <NavHeader admin={admin} />
      <main className="max-w-xl mx-auto mt-12 px-6 space-y-4">
        <h1 className="text-xl font-semibold text-slate-100">Choose a schedule</h1>
        {mine.length === 0 && <p className="text-slate-400" data-no-schedule>You have no schedule of your own yet. Give yourself access on a schedule&apos;s page under Admin.</p>}
        <ul className="divide-y divide-slate-800 border border-slate-700 rounded" data-schedule-list>
          {mine.map((s) => (
            <li key={s.id}>
              <div className="flex items-center justify-between gap-3 px-4 py-3 hover:bg-slate-800 text-slate-200">
                <a href={`${BASE_PATH}/${s.companySlug}/${s.slug}${to === "/" ? "/" : to}`} className="flex-1">{s.name}</a>
                {/* Card #733 slice 2: the company's own schedule list. */}
                {several && <a href={`${BASE_PATH}/${s.companySlug}/schedules`} className="text-xs text-slate-500 hover:underline" data-company-list={s.companySlug}>{s.companySlug}</a>}
              </div>
            </li>
          ))}
        </ul>
      </main>
    </>
  );
}
