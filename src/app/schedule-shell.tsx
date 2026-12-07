import { resolveSchedule } from "@/lib/schedule-context";
import { getSession } from "@/lib/auth-guard";
import { schedulesForLogin } from "@/lib/directory/logins";
import { showsAdminLink } from "@/lib/directory/admin-link";
import { ScheduleProviders } from "./schedule-providers";
import { FIRST_SCHEDULE_ID } from "@/lib/directory/first-schedule";

// Card #612 S3a: the root layout wraps a page under a schedule address in this. It resolves the
// schedule (the middleware's header) and this login's session in it, once per request. A page
// whose schedule can't be resolved, or whose session fails, renders without it: the page's own
// guard then answers (not found, sign in).
export async function ScheduleShell({ address, children }: { address: string; children: React.ReactNode }) {
  const ref = await resolveSchedule().catch(() => null);
  if (!ref) return <>{children}</>;
  const s = await getSession();
  if (s.error) return <>{children}</>;
  const mine = await schedulesForLogin(s.loginId);
  const admin = await showsAdminLink(s.loginId, s.isServerAdmin);
  const schedules = mine.map((r) => ({ name: r.name, companySlug: r.companySlug, prefix: `/${r.companySlug}/${r.slug}` }));
  return (
    <ScheduleProviders info={{ scheduleId: ref.id, prefix: `/${address}`, permissions: s.permissions, groupName: s.groupName, first: ref.id === FIRST_SCHEDULE_ID, schedules, admin }}>
      {children}
    </ScheduleProviders>
  );
}
