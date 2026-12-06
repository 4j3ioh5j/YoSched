import { getDirectorySession } from "@/lib/auth-guard";
import { forwardToAdmin } from "../../forward";

export const dynamic = "force-dynamic";

// Card #733: a schedule's page is now /admin/<company>/<schedule>.
export default async function OldSchedule({ params }: { params: Promise<{ companyId: string; scheduleId: string }> }) {
  const { companyId, scheduleId } = await params;
  return forwardToAdmin(await getDirectorySession(), companyId, scheduleId);
}
