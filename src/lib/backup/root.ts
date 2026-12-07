import os from "node:os";
import path from "node:path";

/** The folder every backup folder lives in. Card #753 slice C: its own module, so the deploy's move tool
 *  (which runs before the build and must not reach the app's database clients) finds the same folder. */
export function backupRoot(): string {
  return process.env.YOSCHED_BACKUP_DIR || path.join(os.homedir(), "yosched-backups");
}
