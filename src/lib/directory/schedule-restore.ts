import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { dirPrisma } from "./client";
import { SessionEndedError, type ActorClaims } from "./dir-write";
import { ScheduleDeletedError, ScheduleErasedError } from "./deleted-errors";
import { decodeBackup } from "@/lib/backup/format";
import { SERVER_BACKUP_KIND } from "@/lib/backup/tables";
import { withRestoreFence } from "@/lib/write-gate";
import { runInSchedule } from "@/lib/schedule-context";
import { refuseIfCompanyMoving } from "./company-moves";

// Card #753 slice F (PLAN r2, approved #5202): a Company Admin restores any one of their company's schedules, and a
// Server Admin any schedule, on the admin schedule page: from that schedule's backup file, from their company
// backup's section for it, or (a Server Admin only) from the server backup. A Schedule Admin restores their schedule
// in Settings, as before. The rights are decided from the session and the address before the file is read, and
// again inside the restore fence; the restore itself writes the schedule's safety copy first.

export class ScheduleRestoreError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "ScheduleRestoreError"; }
}

export const IN_DELETED = "This schedule is in Deleted. Bring it back first (Admin, Deleted), then restore it.";
export const NOT_READY = "This schedule is being made or rebuilt. Finish that first, then restore it.";
export const SERVER_FILE_ONLY_SERVER_ADMIN = "This is the server backup: a Server Admin restores from it. Use your company's backup.";
export const OTHER_COMPANY = "This company backup is from another company.";
export const OTHER_SERVER = "This company backup is from another server. Restore this schedule from its own backup file.";
export const NO_SECTION = "This company backup has no data for this schedule.";
export const OLD_COMPANY_FILE = "This company backup is too old to restore one schedule from. Restore the whole company, or use the schedule's own backup.";
export const LOGINS_FILE = "This is a logins backup: it holds sign-ins only. A Server Admin restores it on Admin, Server.";
export const BAD_SAVED = "Choose one of this schedule's safety copies.";
const FORBIDDEN = "Forbidden";

export type RestoreLevel = "server" | "company";
export type Authority = { level: RestoreLevel; companyId: string; schemaName: string };

/** Who may restore schedule `scheduleId` from the admin page: a fresh read of the session, the schedule and the
 *  caller's rights. Someone with neither right gets 403 whatever the schedule's state (not revealed). */
export async function scheduleRestoreAuthority(actor: ActorClaims, scheduleId: string): Promise<Authority> {
  const [r] = await dirPrisma().$queryRawUnsafe<{ sv: number; ep: string | null; sa: boolean; companyId: string | null; schemaName: string | null;
    status: string | null; deleted: boolean | null; ca: boolean }[]>(
    `SELECT l."sessionVersion" AS sv, (SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default') AS ep, l."isServerAdmin" AS sa,
            s."companyId", s."schemaName", s."status", s."deletedAt" IS NOT NULL AS deleted,
            EXISTS (SELECT 1 FROM yosched_dir."company_admins" ca JOIN yosched_dir."companies" c ON c."id" = ca."companyId"
                     WHERE ca."companyId" = s."companyId" AND ca."loginId" = l."id" AND c."status" = 'active' AND c."deletedAt" IS NULL) AS ca
       FROM yosched_dir."logins" l LEFT JOIN yosched_dir."schedules" s ON s."id" = $2
      WHERE l."id" = $1`, actor.loginId, scheduleId);
  if (!r || r.sv !== actor.sv || !r.ep || r.ep !== actor.ep) throw new SessionEndedError();
  if (!r.sa && !r.ca) throw new ScheduleRestoreError(FORBIDDEN, 403);
  if (!r.companyId || !r.schemaName) throw new ScheduleRestoreError("No such schedule.", 404);
  if (r.status === "erased") throw new ScheduleErasedError();
  if (r.deleted) throw new ScheduleDeletedError(IN_DELETED);
  if (r.status !== "ready") throw new ScheduleRestoreError(NOT_READY, 409);
  return { level: r.sa ? "server" : "company", companyId: r.companyId, schemaName: r.schemaName };
}

const SAVED_NAME = /^pre-restore-[0-9A-Za-z_.-]{1,80}\.yosched-backup$/;

/** This schedule's safety copies, newest first (the admin page lists them; "put back" names one). */
export async function listScheduleSafety(ref: { id: string; schemaName: string }): Promise<{ name: string; bytes: number; madeAt: string }[]> {
  const { scheduleBackupDir } = await import("@/lib/backup/service");
  const dir = scheduleBackupDir(ref);
  let names: string[];
  try { names = (await readdir(dir)).filter((n) => SAVED_NAME.test(n)); } catch { return []; }
  const out = await Promise.all(names.map(async (name) => { const s = await stat(path.join(dir, name)); return { name, bytes: s.size, madeAt: s.mtime.toISOString() }; }));
  return out.sort((a, b) => (a.name < b.name ? 1 : -1));
}

export type ScheduleRestoreInput = { scheduleId: string; actor: ActorClaims; passphrase: string; bytes?: Buffer; keyFile?: Buffer | null; savedName?: string };
export type ScheduleRestoreResult = { from: "schedule" | "company" | "server"; counts: Record<string, number>; safetyFile: string | null; signInRulesSkipped: boolean };
export type ScheduleRestoreHooks = { /** Tests: after the first check and the decode, before the fence. */ beforeFence?: () => Promise<void> };

export async function restoreScheduleAsAdmin(o: ScheduleRestoreInput, hooks: ScheduleRestoreHooks = {}): Promise<ScheduleRestoreResult> {
  const first = await scheduleRestoreAuthority(o.actor, o.scheduleId);
  // Card #613 3a: a schedule of a company frozen for its move is never restored (423), before any decoding.
  await refuseIfCompanyMoving(first.companyId);
  let bytes = o.bytes;
  if (o.savedName !== undefined) {
    if (!SAVED_NAME.test(o.savedName)) throw new ScheduleRestoreError(BAD_SAVED, 400);
    const { scheduleBackupDir } = await import("@/lib/backup/service");
    try { bytes = await readFile(path.join(scheduleBackupDir({ id: o.scheduleId, schemaName: first.schemaName }), o.savedName)); }
    catch { throw new ScheduleRestoreError(BAD_SAVED, 400); }
  }
  if (!bytes) throw new ScheduleRestoreError("Choose a backup file", 400);
  const decoded = await decodeBackup(bytes, o.passphrase, { keyFile: o.keyFile ?? null }); // CPU work, before any lock
  const kind = (decoded as { kind?: unknown } | null)?.kind;
  if (kind === SERVER_BACKUP_KIND) {
    if (first.level !== "server") throw new ScheduleRestoreError(SERVER_FILE_ONLY_SERVER_ADMIN, 403);
    const { restoreServerPart } = await import("@/lib/backup/server-restore");
    await hooks.beforeFence?.();
    const r = await restoreServerPart({ part: "schedule", scheduleId: o.scheduleId, bytes, passphrase: o.passphrase, keyFile: o.keyFile ?? null, actor: o.actor });
    if (r.part !== "schedule") throw new Error("internal: not a schedule result");
    return { from: "server", counts: r.counts, safetyFile: r.safetyFile, signInRulesSkipped: false };
  }
  if (kind === "directory") throw new ScheduleRestoreError(LOGINS_FILE, 400);
  let payload: unknown = decoded;
  let from: ScheduleRestoreResult["from"] = "schedule";
  if (kind === "company-package") {
    const { validateCompanyPackage } = await import("./company-package");
    // Card #790: any file the whole-company restore takes (an older build's too), not only this build's exact migrations.
    const pkg = validateCompanyPackage(decoded, { migrations: "notNewer" });
    if (pkg.packageFormat < 2 || !pkg.company.id || !pkg.server) throw new ScheduleRestoreError(OLD_COMPANY_FILE, 409);
    const me = await dirPrisma().serverSettings.findUnique({ where: { id: "default" }, select: { serverId: true } });
    if (!me || pkg.server.id !== me.serverId) throw new ScheduleRestoreError(OTHER_SERVER, 409);
    if (pkg.company.id !== first.companyId) throw new ScheduleRestoreError(OTHER_COMPANY, 409);
    const sec = pkg.schedules.find((s) => s.id === o.scheduleId);
    if (!sec) throw new ScheduleRestoreError(NO_SECTION, 404);
    payload = sec.backup;
    from = "company";
  }
  await hooks.beforeFence?.();
  const { restoreBackup } = await import("@/lib/backup/service");
  return withRestoreFence(async () => {
    // Card #788's lesson: the rights that count are the ones read here, under the fence.
    const a = await scheduleRestoreAuthority(o.actor, o.scheduleId);
    if (a.companyId !== first.companyId) throw new ScheduleRestoreError("This schedule moved to another company. Reload the page.", 409);
    await refuseIfCompanyMoving(a.companyId); // card #613 3a: again under the fence, before any write
    const r = await runInSchedule({ id: o.scheduleId, schemaName: a.schemaName }, () =>
      restoreBackup(Buffer.alloc(0), o.passphrase, "replace", null, payload, a.level === "server" ? { serverSettings: true } : {}));
    return { from, counts: r.counts, safetyFile: r.safetyFile ? path.basename(r.safetyFile) : null, signInRulesSkipped: r.signInRulesSkipped };
  });
}
