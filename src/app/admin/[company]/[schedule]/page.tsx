import { notFound, redirect } from "next/navigation";
import { schedulesForLogin } from "@/lib/directory/logins";
import { strandedLogins } from "@/lib/directory/delete";
import { getDirectorySession } from "@/lib/auth-guard";
import { resolveAdminAddress } from "@/lib/directory/admin-address";
import { NavHeader } from "../../../nav-header";
import { loadManaged } from "../../load";
import { ScheduleView } from "./schedule-view";

export const dynamic = "force-dynamic";

// Card #719: a schedule's page. Card #733: by web address (/admin/<company>/<schedule>): only a
// schedule of the company named in the address; old addresses forward, only within what this login manages.
export default async function Schedule({ params }: { params: Promise<{ company: string; schedule: string }> }) {
  const { company: companyParam, schedule: scheduleParam } = await params;
  const { loginId, isServerAdmin, o } = await loadManaged(await getDirectorySession());
  const found = await resolveAdminAddress(o, companyParam, scheduleParam);
  if (found.kind === "redirect") redirect(found.to);
  if (found.kind !== "found" || !found.schedule) notFound();
  const { company, schedule } = found;
  // Open: only a schedule this login can open. Copy (card #612 S4): only one it can back up.
  const own = (await schedulesForLogin(loginId)).find((s) => s.id === schedule.id);
  // Card #719 2a: every administrator of the company may delete it (the route checks again), except
  // the server's first schedule. The box lists who would be left with no schedule to open.
  const canDelete = schedule.id !== o.firstScheduleId;
  const stranded = canDelete ? (await strandedLogins([schedule.id])).map((p) => ({ ...p, you: p.loginId === loginId })) : [];
  return (
    <>
      <NavHeader admin={true} />
      <main className="mx-auto mt-12 mb-20 max-w-3xl px-6">
        <ScheduleView isServerAdmin={isServerAdmin} company={company} schedule={schedule} canOpen={!!own} canCopy={!!own?.canBackUp}
          canDelete={canDelete} stranded={stranded} />
      </main>
    </>
  );
}
