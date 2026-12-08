import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import Link from "next/link";
import { getDirectorySession } from "@/lib/auth-guard";
import { goSchedules } from "@/lib/directory/company-moves";
import { MovedNotice } from "./moved-notice";
import { isAnyCompanyAdmin } from "@/lib/directory/company-admin";
import { showsAdminLink } from "@/lib/directory/admin-link";
import { goDestination, LAST_SCHEDULE_COOKIE, safeGoTarget } from "@/lib/address";
import { NavHeader } from "../nav-header";
import { currentAddress } from "@/lib/directory/addresses";

export const dynamic = "force-dynamic";

// Card #612 S3a: where a signed-in login lands when the address names no schedule (the home
// page, an old bookmark like /staff). ?to= keeps the page it asked for, inside the schedule.
export default async function Go({ searchParams }: { searchParams: Promise<{ to?: string | string[]; deleted?: string | string[]; erased?: string | string[] }> }) {
  const r = await getDirectorySession();
  if (r.error) redirect(r.mustChangePassword || r.mustSetUpTotp ? "/account" : "/login?relogin=1");
  const sp = await searchParams;
  // Card #733: the menu's Admin link on the two notice pages below.
  const admin = sp.erased !== undefined || sp.deleted !== undefined ? await showsAdminLink(r.loginId, r.isServerAdmin) : false;
  // Card #719 2b: the page asked for belongs to a schedule that was erased for good. Its address stays
  // reserved, so it never leads anywhere else.
  if (sp.erased !== undefined) {
    return (
      <>
        <NavHeader admin={admin} />
        <main className="max-w-xl mx-auto mt-16 px-6 text-slate-300 space-y-3" data-schedule-erased>
          <h1 className="text-xl font-semibold text-slate-100">This schedule was erased</h1>
          <p>Its data was erased for good and can&apos;t be restored. Its address stays reserved, so it never leads to another schedule.</p>
          <p><Link href="/go" className="text-sky-400 hover:underline">Go to your schedules</Link></p>
        </main>
      </>
    );
  }
  // Card #719: the page asked for belongs to a deleted schedule. Say so (never a guess elsewhere), with
  // the way to the schedules this login can open.
  if (sp.deleted !== undefined) {
    return (
      <>
        <NavHeader admin={admin} />
        <main className="max-w-xl mx-auto mt-16 px-6 text-slate-300 space-y-3" data-schedule-deleted>
          <h1 className="text-xl font-semibold text-slate-100">This schedule was deleted</h1>
          <p>The schedule at this address was deleted. A server administrator can restore it.</p>
          <p><Link href="/go" className="text-sky-400 hover:underline">Go to your schedules</Link></p>
        </main>
      </>
    );
  }
  const to = safeGoTarget(Array.isArray(sp.to) ? sp.to[0] : sp.to);
  // Card #683: a cookie naming an old address leads to where that schedule is now.
  const cookie = (await cookies()).get(LAST_SCHEDULE_COOKIE)?.value;
  const [co, sl, extra] = (cookie ?? "").split("/");
  const last = co && sl && extra === undefined ? (await currentAddress(co, sl)) ?? cookie : cookie;
  // Card #613 3c: never a schedule of a company switched to another server (its pages here only forward there).
  const { mine, movedTo } = await goSchedules(r.loginId);
  const d = goDestination(to, last, mine);
  if (d.kind !== "none") redirect(d.path);
  // A person whose only schedules moved is told where.
  if (movedTo.length) {
    return (
      <>
        <NavHeader admin={await showsAdminLink(r.loginId, r.isServerAdmin)} />
        <MovedNotice movedTo={movedTo} />
      </>
    );
  }
  // Card #612 S4: an administrator (server or company) with no schedule of their own manages access.
  if (r.isServerAdmin || (await isAnyCompanyAdmin(r.loginId))) redirect("/admin");
  return (
    <>
      {/* Reached only by a login that administers nothing: no Admin link. */}
      <NavHeader admin={false} />
      <main className="max-w-xl mx-auto mt-16 px-6 text-slate-300 space-y-3" data-no-schedule>
        <h1 className="text-xl font-semibold text-slate-100">No schedule yet</h1>
        <p>Your login can&apos;t open any schedule on this server yet. Ask the person who manages your schedule to add you.</p>
      </main>
    </>
  );
}
