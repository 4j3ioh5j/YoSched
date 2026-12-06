import { notFound, redirect } from "next/navigation";
import { getDirectorySession } from "@/lib/auth-guard";
import { adminPathById } from "@/lib/directory/admin-address";
import { loadManaged } from "@/app/admin/load";

// Card #733: the Admin pages moved from /schedules/companies/<company id>/<schedule id> to
// /admin/<company>/<schedule>. An old link or bookmark forwards, only to a company this login manages
// and a schedule of that company; anything else is not found.
export async function forwardToAdmin(r: Awaited<ReturnType<typeof getDirectorySession>>, companyId?: string, scheduleId?: string): Promise<never> {
  const { o } = await loadManaged(r);
  const to = adminPathById(o, companyId, scheduleId);
  if (!to) notFound();
  redirect(to);
}
