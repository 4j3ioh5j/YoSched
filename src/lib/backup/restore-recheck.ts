import { SessionEndedError, type ActorClaims } from "@/lib/directory/dir-write";
import { ScheduleRestoreError } from "@/lib/directory/schedule-restore";
import type { Db } from "./engine";

// Card #753 slice F (PLAN r2, warning 1): the Settings restore checks its caller AGAIN inside the restore, right
// after the first-run lock (the documented lock order: that lock first, then the users and groups reads). A session
// ended, or a group that lost data:backup, while the restore waited for the fence: nothing is written.

export const NO_LONGER_ALLOWED = "You can no longer restore this schedule.";

export function settingsRecheck(actor: ActorClaims): (db: Db) => Promise<void> {
  return async (db) => {
    const [r] = await db.query<{ sv: number; ep: string | null; ok: boolean }>(
      `SELECT l."sessionVersion" AS sv, (SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default') AS ep,
              EXISTS (SELECT 1 FROM "users" u JOIN "groups" g ON g."id" = u."groupId"
                       WHERE u."loginId" = l."id" AND u."isActive" AND 'data:backup' = ANY(g."permissions")) AS ok
         FROM yosched_dir."logins" l WHERE l."id" = $1`, actor.loginId);
    if (!r || r.sv !== actor.sv || !r.ep || r.ep !== actor.ep) throw new SessionEndedError();
    if (!r.ok) throw new ScheduleRestoreError(NO_LONGER_ALLOWED, 403);
  };
}
