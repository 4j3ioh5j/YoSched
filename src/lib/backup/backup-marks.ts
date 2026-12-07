import { dirPrisma } from "@/lib/directory/client";
import { SCHEMA_NAME_RE } from "@/lib/directory/db-url";

// Card #795 (the owner: "make any backup count"): every file that holds a schedule's data counts toward that
// schedule's Backup due reminder, not only the schedule's own backup. The server file (automatic and
// downloaded), a company package and a schedule package mark each schedule they hold.
//
// The mark is only the reminder's time (backup_status.lastBackupAt). The file already exists when it runs,
// so it is best effort: each schedule is marked on its own, a failure is logged and skipped, and nothing here
// ever fails the backup, the download or the run. Every statement is bounded (statement and lock timeouts),
// so a busy table can't hold a download. The time only moves forward (GREATEST): a concurrent restore that
// marks now() keeps its newer time. `at` is taken before the file's first schedule snapshot, so a mark is
// never later than the data it stands for.

export type BackupMark = { scheduleId: string; at: Date };

/** Each statement's bound (a setting would be wrong here: it guards a reminder write, not a policy). */
export const MARK_TIMEOUT_MS = 5_000;

type Log = (msg: string) => void;
const defaultLog: Log = (m) => console.log(m);

/** Mark each schedule (ready, not erased) as backed up at its `at`. Returns how many were marked. Never throws. */
export async function markSchedulesBackedUp(marks: BackupMark[], log: Log = defaultLog): Promise<number> {
  const latest = new Map<string, Date>();
  for (const m of marks) {
    if (typeof m?.scheduleId !== "string" || !(m.at instanceof Date) || Number.isNaN(m.at.getTime())) continue;
    const had = latest.get(m.scheduleId);
    if (!had || had < m.at) latest.set(m.scheduleId, m.at);
  }
  if (!latest.size) return 0;
  let rows: { id: string; schemaName: string }[];
  try {
    rows = await bounded((tx) => tx.$queryRawUnsafe<{ id: string; schemaName: string }[]>(
      `SELECT "id", "schemaName" FROM yosched_dir."schedules" WHERE "id" = ANY($1::text[]) AND "status" = 'ready' AND "erasedAt" IS NULL ORDER BY "id"`,
      [...latest.keys()]));
  } catch (e) {
    log(`[backup] the backup was made, but the Backup due reminder couldn't be updated (${why(e)})`);
    return 0;
  }
  let marked = 0;
  for (const r of rows) {
    if (!SCHEMA_NAME_RE.test(r.schemaName) || r.schemaName === "yosched_dir") {
      log(`[backup] skipped the Backup due reminder of schedule ${r.id}: its storage area name is not valid`);
      continue;
    }
    try {
      await bounded((tx) => tx.$executeRawUnsafe(
        `INSERT INTO "${r.schemaName}"."backup_status" ("id", "lastBackupAt", "updatedAt") VALUES ('default', $1, now())
         ON CONFLICT ("id") DO UPDATE SET "lastBackupAt" = GREATEST("backup_status"."lastBackupAt", EXCLUDED."lastBackupAt"), "updatedAt" = now()`,
        latest.get(r.id)!));
      marked++;
    } catch (e) {
      log(`[backup] the backup was made, but schedule ${r.id}'s Backup due reminder couldn't be updated (${why(e)})`);
    }
  }
  return marked;
}

type Tx = Parameters<Parameters<ReturnType<typeof dirPrisma>["$transaction"]>[0]>[0];

/** One short transaction whose statements can't wait longer than MARK_TIMEOUT_MS (a lock wait included). */
async function bounded<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  return dirPrisma().$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${MARK_TIMEOUT_MS}`);
    await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = ${MARK_TIMEOUT_MS}`);
    return fn(tx);
  }, { maxWait: MARK_TIMEOUT_MS, timeout: MARK_TIMEOUT_MS * 2 });
}

function why(e: unknown): string {
  const msg = e instanceof Error ? e.message : String(e);
  return msg.replace(/\s+/g, " ").slice(0, 200);
}
