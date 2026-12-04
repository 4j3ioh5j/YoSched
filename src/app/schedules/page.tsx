import { redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { schedulesForLogin } from "@/lib/directory/logins";
import { safeGoTarget } from "@/lib/address";
import { BASE_PATH } from "@/lib/base-path";
import { NavHeader } from "../nav-header";
import { managedCompanies } from "@/lib/directory/company-admin";
import { ScheduleAdmin } from "./schedule-admin";

export const dynamic = "force-dynamic";

// Card #612 S3a: the schedules this login may open. Each link is a full page load into that
// schedule's address (the browser's stored state and providers belong to one schedule).
export default async function Schedules({ searchParams }: { searchParams: Promise<{ to?: string | string[] }> }) {
  const r = await getDirectorySession();
  if (r.error) redirect(r.mustChangePassword || r.mustSetUpTotp ? "/account" : "/login?relogin=1");
  const sp = await searchParams;
  const to = safeGoTarget(Array.isArray(sp.to) ? sp.to[0] : sp.to);
  const mine = await schedulesForLogin(r.loginId);
  // Card #612 S4: server and company administrators make and copy schedules in the companies they
  // manage (Copy: those schedules they can back up), and reach the manage-access page.
  const companies = await managedCompanies(r.loginId);
  if (!mine.length && !companies.length) redirect("/go");
  const several = new Set(mine.map((s) => s.companySlug)).size > 1;
  const managed = new Set(companies.map((c) => c.id));
  return (
    <>
      <NavHeader />
      <main className="max-w-xl mx-auto mt-12 px-6 space-y-4">
        <h1 className="text-xl font-semibold text-slate-100">Choose a schedule</h1>
        {mine.length === 0 && <p className="text-slate-400" data-no-schedule>You have no schedule of your own yet. Grant yourself access on the manage page.</p>}
        <ul className="divide-y divide-slate-800 border border-slate-700 rounded" data-schedule-list>
          {mine.map((s) => (
            <li key={s.id}>
              <a href={`${BASE_PATH}/${s.companySlug}/${s.slug}${to === "/" ? "/" : to}`} className="flex items-center justify-between px-4 py-3 hover:bg-slate-800 text-slate-200">
                <span>{s.name}</span>
                {several && <span className="text-xs text-slate-500">{s.companySlug}</span>}
              </a>
            </li>
          ))}
        </ul>
        {companies.length > 0 && (
          <p><a href={`${BASE_PATH}/schedules/manage`} className="text-sky-400 hover:underline" data-manage-link>Manage companies and access</a></p>
        )}
        {companies.length > 0 && <ScheduleAdmin companies={companies.map((c) => ({ id: c.id, name: c.name }))}
          copyable={mine.filter((s) => s.canBackUp && managed.has(s.companyId)).map((s) => ({ id: s.id, name: s.name }))} />}
      </main>
    </>
  );
}
