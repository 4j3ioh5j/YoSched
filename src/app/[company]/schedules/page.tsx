import { headers } from "next/headers";
import { notFound, redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { SCHEDULE_HEADER } from "@/lib/address";
import { BASE_PATH } from "@/lib/base-path";
import { schedulesForLogin } from "@/lib/directory/logins";
import { listSchedules } from "@/lib/directory/schedules";
import { managedCompanies } from "@/lib/directory/company-admin";
import { activeCompanies, resolveCompanyList } from "@/lib/directory/company-list";
import { showsAdminLink } from "@/lib/directory/admin-link";
import { NavHeader } from "../../nav-header";

export const dynamic = "force-dynamic";

// Card #733 slice 2: /<company>/schedules, a company's schedule list. Who sees what is decided in
// resolveCompanyList. Opening a schedule is a full page load into its address (the browser's stored
// state and providers belong to one schedule); Manage links go to the Admin area.
export default async function CompanySchedules({ params }: { params: Promise<{ company: string }> }) {
  // A schedule address rewrites to its rest (/<co>/<sched>/staff/schedules → /staff/schedules), which
  // lands here too: that is no company's list. The middleware sets this header only for a schedule
  // address (a client's own is always removed).
  if ((await headers()).get(SCHEDULE_HEADER)) notFound();
  const { company: param } = await params;
  const r = await getDirectorySession();
  if (r.error) redirect(r.mustChangePassword || r.mustSetUpTotp ? "/account" : "/login?relogin=1");
  const [companies, managed, open, all, admin] = await Promise.all([
    activeCompanies(), managedCompanies(r.loginId), schedulesForLogin(r.loginId),
    listSchedules({ fresh: true }), showsAdminLink(r.loginId, r.isServerAdmin),
  ]);
  const schedules = all.filter((s) => s.status === "ready" && !s.deleted);
  const t = await resolveCompanyList({ companies, managed: new Set(managed.map((c) => c.id)), open, schedules }, param);
  if (t.kind === "redirect") redirect(t.to);
  if (t.kind !== "found") notFound();
  const co = t.company;
  const btn = "rounded border border-slate-600 px-2 py-1 text-xs text-slate-200 hover:bg-slate-800";
  return (
    <>
      <NavHeader admin={admin} />
      <main className="max-w-xl mx-auto mt-12 px-6 space-y-4">
        <div className="flex items-center justify-between gap-4">
          <h1 className="text-xl font-semibold text-slate-100">{co.name} schedules</h1>
          {t.manages && <a href={`${BASE_PATH}/admin/${co.slug}`} className={btn} data-manage-company>Manage company</a>}
        </div>
        {t.rows.length === 0 && <p className="text-slate-400" data-no-schedule>This company has no schedules yet.</p>}
        {t.rows.length > 0 && (
          <ul className="divide-y divide-slate-800 border border-slate-700 rounded" data-schedule-list>
            {t.rows.map((s) => (
              <li key={s.id} className="flex items-center justify-between gap-3 px-4 py-3 text-slate-200">
                {s.open
                  ? <a href={`${BASE_PATH}/${co.slug}/${s.slug}/`} className="hover:underline" data-open={s.slug}>{s.name}</a>
                  : <span data-closed={s.slug}>{s.name}</span>}
                {t.manages && <a href={`${BASE_PATH}/admin/${co.slug}/${s.slug}`} className={btn} data-manage={s.slug}>Manage</a>}
              </li>
            ))}
          </ul>
        )}
      </main>
    </>
  );
}
