import type { Db } from "./engine";
import type { BackupPayload } from "./tables";

// Card #612 S3a (C3, R3): the server's security settings live in the directory
// (yosched_dir.server_settings), and the first schedule keeps a copy of them in its two old
// columns (scheduling_preferences.requireTotp / deviceTrustDays), which nothing reads any more
// (card #753 slice B ended the copy). After a schedule restore, in the restore's transaction:
//   - a file made BEFORE the settings moved (its migration list lacks SERVER_SETTINGS_MIGRATION)
//     still speaks for the server's policy: the server takes the stricter of the two (two-factor
//     required if either requires it; the shorter trusted-device period);
//   - a newer file never changes the server's settings (they are backed up with the logins).

/** The schedule migration that moved the security settings to the directory. */
export const SERVER_SETTINGS_MIGRATION = "20261226000000_server_settings_612";

const clampDays = (n: unknown): number | null => (typeof n === "number" && Number.isFinite(n) ? Math.min(365, Math.max(1, Math.round(n))) : null);

export async function reconcileServerSettingsAfterScheduleRestore(db: Db, payload: Pick<BackupPayload, "migrations" | "tables">): Promise<void> {
  const [{ t }] = await db.query<{ t: string | null }>(`SELECT to_regclass('yosched_dir."server_settings"')::text AS t`);
  if (!t) return; // the directory hasn't been migrated yet: nothing to reconcile
  if (!payload.migrations.includes(SERVER_SETTINGS_MIGRATION)) {
    const prefs = (payload.tables.scheduling_preferences ?? [])[0] as { requireTotp?: unknown; deviceTrustDays?: unknown } | undefined;
    const require = prefs?.requireTotp === true;
    const days = clampDays(prefs?.deviceTrustDays);
    // Never weaker: OR for two-factor, the shorter period.
    await db.exec(
      `UPDATE yosched_dir."server_settings"
          SET "requireTotp" = "requireTotp" OR $1::boolean,
              "deviceTrustDays" = least("deviceTrustDays", coalesce($2::int, "deviceTrustDays")),
              "updatedAt" = now()
        WHERE "id" = 'default' AND ("requireTotp" < $1::boolean OR "deviceTrustDays" > coalesce($2::int, "deviceTrustDays"))`,
      require, days);
  }
}

/** Card #753 F: a file made before the settings moved, holding the old sign-in rules (what a restore by someone
 *  who isn't a Server Admin leaves out, and says so). */
export function carriesOldSignInRules(payload: Pick<BackupPayload, "migrations" | "tables">): boolean {
  return !payload.migrations.includes(SERVER_SETTINGS_MIGRATION) && (payload.tables.scheduling_preferences ?? []).length > 0;
}
