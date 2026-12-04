"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useScheduleInfo } from "../schedule-providers";

// Card #319: "Require two-factor sign-in for every login". Card #612 S3a: a server security
// setting now, changed only in Settings › Server Security by a server administrator. Here it is a
// notice: what the server holds, and how many of this schedule's logins still need to set it up.
export function RequireTotpSwitch({ isServerAdmin }: { isServerAdmin: boolean }) {
  const [saved, setSaved] = useState<{ requireTotp: boolean; pendingLogins: number } | null>(null);
  const schedule = useScheduleInfo();

  useEffect(() => {
    let live = true;
    fetch("/api/settings/require-totp").then((res) => (res.ok ? res.json() : null)).then((d) => { if (live && d) setSaved(d); }, () => {});
    return () => { live = false; };
  }, []);

  if (!saved) return null;
  return (
    <div className="mb-4 px-3 py-2.5 bg-slate-800/40 border border-slate-700/50 rounded text-xs text-slate-500 space-y-1" data-require-totp-notice>
      <div className="flex items-center gap-2">
        <span className="text-slate-300">
          Two-factor sign-in is {saved.requireTotp ? "required" : "not required"} for every login on this server.
        </span>
        {saved.requireTotp && saved.pendingLogins > 0 && (
          <span className="ml-auto text-amber-400">
            {saved.pendingLogins} login{saved.pendingLogins === 1 ? "" : "s"} still need{saved.pendingLogins === 1 ? "s" : ""} to set it up
          </span>
        )}
      </div>
      <p>
        {isServerAdmin
          ? <>Change it in <Link href={`${schedule?.prefix ?? ""}/settings#server-security`} className="text-blue-400 hover:underline">Settings › Server Security</Link>.</>
          : "A server administrator changes it."}
      </p>
    </div>
  );
}
