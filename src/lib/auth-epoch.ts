import { getDirEpoch, ROTATE_DIR_EPOCH_SQL, newEpochValue } from "@/lib/directory/logins";

// Card #319: the server's auth epoch. Every session token and trusted-device cookie names it;
// rotating it ends everything issued before. Card #612 S2: it lives in the directory
// (yosched_dir.auth_state), since a login is shared by every schedule. A restore of one schedule
// no longer rotates it (that would sign out every schedule): it ends the sessions of that
// schedule's logins instead (src/lib/backup/logins-restore.ts). First-run setup rotates it.

type Exec = { exec(sql: string, ...params: unknown[]): Promise<number> };

/** The current epoch (created on first use if the row is missing). */
export function getEpoch(): Promise<string> {
  return getDirEpoch();
}

/** Replace the epoch inside the caller's transaction (the SQL names the directory schema). */
export async function rotateEpoch(db: Exec): Promise<void> {
  await db.exec(ROTATE_DIR_EPOCH_SQL, newEpochValue());
}
