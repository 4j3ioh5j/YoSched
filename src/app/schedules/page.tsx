import { redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { schedulesForLogin } from "@/lib/directory/logins";
import { safeGoTarget } from "@/lib/address";
import { BASE_PATH } from "@/lib/base-path";
import { NavHeader } from "../nav-header";
import { dirPrisma } from "@/lib/directory/client";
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
  if (!mine.length) redirect("/go");
  const several = new Set(mine.map((s) => s.companySlug)).size > 1;
  // Card #612 S3b: server administrators make and copy schedules here (Copy: those they can back up).
  const companies = r.isServerAdmin ? await dirPrisma().company.findMany({ where: { status: "active" }, select: { id: true, name: true }, orderBy: { name: "asc" } }) : [];
  return (
    <>
      <NavHeader />
      <main className="max-w-xl mx-auto mt-12 px-6 space-y-4">
        <h1 className="text-xl font-semibold text-slate-100">Choose a schedule</h1>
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
        {r.isServerAdmin && <ScheduleAdmin companies={companies} copyable={mine.filter((s) => s.canBackUp).map((s) => ({ id: s.id, name: s.name }))} />}
      </main>
    </>
  );
}
