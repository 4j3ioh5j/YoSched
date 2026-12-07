"use client";

import { BASE_PATH } from "@/lib/base-path";
import { Button } from "@/components/ui/button";
import type { AutoNotices } from "@/lib/backup/auto-notices";
import { useDirRequest } from "./use-dir-request";

// Card #796 S5b: on the Admin home, what needs a person about automatic backups. Without the server's checked key no
// automatic backup at any level can be made; schedules whose automatic backup is off with nobody's choice recorded
// (switched off before the record of who chose existed) are listed, each with Turn on (server administrators only).
// After a Turn on the page reloads, so the list is always the saved state.

export const WAITING_SERVER_ADMIN = "Automatic backups are waiting for the server's key. No automatic backup can be made until you make it in Admin › Server.";
export const WAITING_OTHERS = "Automatic backups are waiting for the server's key. No automatic backup can be made until a server administrator makes it in Admin › Server.";
export const OFF_HEADING = "Automatic backup is off for:";
export const TURN_ON_ROUTE = "/api/server/backup/auto/schedule-on";

export function AutoBackupNotices({ notices, isServerAdmin }: { notices: AutoNotices; isServerAdmin: boolean }) {
  const req = useDirRequest();
  const off = isServerAdmin ? notices.off : [];
  if (!notices.waitingForServerKey && !off.length) return null;
  return (
    <section className="mb-8 space-y-3 rounded border border-amber-700/60 bg-amber-950/20 p-4 text-sm" data-auto-backup-notices>
      {notices.waitingForServerKey && (
        <p className="text-amber-300" data-waiting-server-key>{isServerAdmin ? WAITING_SERVER_ADMIN : WAITING_OTHERS}</p>
      )}
      {off.length > 0 && (
        <div data-auto-off-list>
          <p className="text-amber-300">{OFF_HEADING}</p>
          <ul className="mt-1 space-y-1">
            {off.map((s) => (
              <li key={s.id} className="flex items-center gap-3" data-auto-off={s.id}>
                <a className="text-sky-400 hover:underline" href={`${BASE_PATH}${s.href}`}>{s.companyName} › {s.name}</a>
                <Button disabled={req.busy} onClick={() => req.post(TURN_ON_ROUTE, { scheduleId: s.id })}>Turn on</Button>
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-slate-400">Each was switched off before YoSched recorded who chose it. Turn on starts its daily automatic backup.</p>
        </div>
      )}
      {req.error && <p className="text-red-400" data-auto-notice-error>{req.error}</p>}
    </section>
  );
}
