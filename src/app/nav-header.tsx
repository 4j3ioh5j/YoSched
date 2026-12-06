"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { signOut, useSession } from "next-auth/react";
import { BackupDuePill } from "./backup-due-pill";
import { useScheduleInfo } from "./schedule-providers";
import { BASE_PATH } from "@/lib/base-path";
import { buttonClass } from "@/components/ui/button";

// A list in requiredPermission means every one of them (card #367: Ask ships the schedule, so it needs both).
const NAV_ITEMS: { label: string; href: string; requiredPermission: string | string[] | null }[] = [
  { label: "Schedule", href: "/", requiredPermission: null },
  { label: "My Requests", href: "/my-requests", requiredPermission: "requests:self" },
  { label: "Requests", href: "/requests", requiredPermission: "requests:view" },
  { label: "Staff", href: "/staff", requiredPermission: "staff:view" },
  { label: "Statistics", href: "/equity", requiredPermission: "statistics:view" },
  { label: "Ask", href: "/ask", requiredPermission: ["statistics:view", "schedule:view"] },
  { label: "Settings", href: "/settings", requiredPermission: "settings:view" },
  { label: "Users", href: "/users", requiredPermission: "users:view" },
];

const GROUP_BADGE: Record<string, string> = {
  Admin: "bg-amber-700 text-amber-100",
  "Super User": "bg-blue-700 text-blue-100",
  Scheduler: "bg-emerald-700 text-emerald-100",
  Staff: "bg-slate-600 text-slate-300",
};

/** `admin` (card #733): a page with no schedule says whether this login sees the Admin link (a server or
 *  company administrator, from the directory). Inside a schedule, the schedule's own info says it. */
export function NavHeader({ admin = false }: { admin?: boolean }) {
  const pathname = usePathname();
  const { data: session } = useSession();
  // Card #612 S3a: permissions and group are this schedule's (ScheduleProviders), never the
  // token's. A directory page (account) has no schedule: no schedule menu, no backup notice.
  const schedule = useScheduleInfo();
  const permissions = schedule?.permissions ?? [];
  const groupName = schedule?.groupName ?? "";
  // Links inside the schedule keep its address prefix; the path below it decides what's active.
  const inSchedule = (href: string) => (schedule ? `${schedule.prefix}${href === "/" ? "/" : href}` : href);
  const here = schedule && pathname.startsWith(schedule.prefix) ? pathname.slice(schedule.prefix.length) || "/" : pathname;

  return (
    <header data-print-hide className="flex items-center justify-between px-6 py-3 border-b border-slate-700 bg-slate-900 shrink-0">
      {schedule ? (
        <Link href={inSchedule("/")} className="text-xl font-bold tracking-tight hover:text-blue-400 transition-colors">
          <span className="text-white">Yo</span><span style={{ color: "#63b3ed" }}>Sched</span>
        </Link>
      ) : (
        // A directory page: entering a schedule is always a full page load (S3a).
        <a href={`${BASE_PATH}/go`} className="text-xl font-bold tracking-tight hover:text-blue-400 transition-colors">
          <span className="text-white">Yo</span><span style={{ color: "#63b3ed" }}>Sched</span>
        </a>
      )}
      <nav className="flex items-center gap-1">
        {(schedule ? NAV_ITEMS : []).filter((item) => !item.requiredPermission || [item.requiredPermission].flat().every((p) => permissions.includes(p))).map((item) => {
          const active = item.href === "/" ? here === "/" : here.startsWith(item.href);
          return (
            <Link
              key={item.href}
              href={inSchedule(item.href)}
              className={[
                "px-3 py-1 text-sm rounded transition-colors",
                active
                  ? "bg-slate-700 text-slate-100 font-medium"
                  : "text-slate-400 hover:text-slate-200",
              ].join(" ")}
            >
              {item.label}
            </Link>
          );
        })}
        {(schedule ? schedule.admin : admin) && (
          // Card #733: the Admin area has no schedule: leaving one is a full page load, as for the logo.
          <a href={`${BASE_PATH}/admin`} data-admin-link=""
            className={["px-3 py-1 text-sm rounded transition-colors", !schedule && (pathname === "/admin" || pathname.startsWith("/admin/"))
              ? "bg-slate-700 text-slate-100 font-medium" : "text-slate-400 hover:text-slate-200"].join(" ")}>Admin</a>
        )}
      </nav>
      {schedule && schedule.schedules.length >= 2 && (
        // Card #612 S3a: switching schedules is a full page load (the browser's state is per schedule).
        <select
          aria-label="Schedule"
          data-schedule-switcher
          value={schedule.prefix}
          onChange={(e) => { window.location.assign(`${BASE_PATH}${e.target.value}/`); }}
          className="bg-slate-800 border border-slate-700 rounded px-2 py-1 text-sm text-slate-200"
        >
          {schedule.schedules.map((s) => (
            <option key={s.prefix} value={s.prefix}>
              {new Set(schedule.schedules.map((x) => x.companySlug)).size > 1 ? `${s.companySlug} · ${s.name}` : s.name}
            </option>
          ))}
        </select>
      )}
      {session?.user && (
        <div className="flex items-center gap-3">
          {schedule && <BackupDuePill />}
          {/* The account page is a directory page: leaving the schedule is a full page load. */}
          <a href={`${BASE_PATH}/account`} className="flex items-center gap-2 px-2.5 py-1 rounded border border-slate-700 hover:border-slate-500 hover:bg-slate-800 transition-colors">
            <span className="text-sm text-slate-200">{session.user.name}</span>
            {groupName && (
              <span className={`inline-block w-[88px] text-center text-xs py-0.5 rounded ${GROUP_BADGE[groupName] || "bg-slate-600 text-slate-300"}`}>
                {groupName}
              </span>
            )}
          </a>
          <button
            onClick={async () => {
              await signOut({ redirect: false });
              window.location.href = `${BASE_PATH}/login`;
            }}
            className={buttonClass("secondary", "small")}
          >
            Sign out
          </button>
        </div>
      )}
    </header>
  );
}
