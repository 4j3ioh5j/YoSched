"use client";

import { SessionProvider } from "next-auth/react";
import { AUTH_BASE_PATH } from "@/lib/base-path";
// Installs the client fetch interceptor (prefixes app-absolute fetches with basePath).
import "./base-path-fetch";

export function Providers({ children }: { children: React.ReactNode }) {
  return (
    // Card #612 S3a: the schedule's own providers (time zone, presence) are in ScheduleProviders,
    // only under a schedule address (src/app/schedule-shell.tsx).
    <SessionProvider basePath={AUTH_BASE_PATH}>{children}</SessionProvider>
  );
}
