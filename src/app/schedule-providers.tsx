"use client";

import { createContext, useContext } from "react";
import { PresenceProvider } from "./presence-provider";
import { TimeZoneProvider } from "./time-zone-provider";
import { setStorageScope } from "@/lib/sched-storage";

// Card #612 S3a: what a page under a schedule address knows about its schedule. Set once by
// the root layout (src/app/schedule-shell.tsx) from the address and this schedule's session;
// absent on directory pages (sign-in, account, the schedule picker).
export type ScheduleInfo = {
  /** The schedule's directory id: stable, unlike its renamable slugs (storage keys use it). */
  scheduleId: string;
  /** "/<company>/<schedule>": the address prefix, basePath-relative. */
  prefix: string;
  /** This login's permissions and group in THIS schedule (never from the sign-in token). */
  permissions: string[];
  groupName: string;
  /** The first schedule (schema public): it takes over the browser's old, shared stored values. */
  first: boolean;
  /** Every schedule this login may open (the header's switcher shows them when there are 2 or more). */
  schedules: { name: string; companySlug: string; prefix: string }[];
  /** Card #733: the top menu shows the Admin link (a server or company administrator). */
  admin: boolean;
};

const ScheduleContext = createContext<ScheduleInfo | null>(null);

/** The current schedule, or null on a directory page. */
export function useScheduleInfo(): ScheduleInfo | null {
  return useContext(ScheduleContext);
}

/** Card #612 S3a: an in-app page path inside the current schedule ("/staff" → "/acme/icu/staff").
 *  Next adds the basePath. On a directory page the path is returned as is. */
export function useSchedHref(): (path: string) => string {
  const info = useContext(ScheduleContext);
  return (path: string) => (info ? `${info.prefix}${path === "/" ? "/" : path}` : path);
}

/** The providers that only make sense inside a schedule: its time zone and the editors' presence. */
export function ScheduleProviders({ info, children }: { info: ScheduleInfo; children: React.ReactNode }) {
  // Before any child renders: what the browser stores belongs to this schedule (sched-storage.ts).
  setStorageScope({ id: info.scheduleId, first: info.first });
  return (
    <ScheduleContext.Provider value={info}>
      <TimeZoneProvider>
        <PresenceProvider canEdit={info.permissions.includes("schedule:edit")}>{children}</PresenceProvider>
      </TimeZoneProvider>
    </ScheduleContext.Provider>
  );
}
