// Card #753 slice E1: restore from a server file (src/lib/backup/server-backup.ts) on Admin › Server, one part
// at a time, a Server Admin only (slice F widens who may restore at each level):
//  - "signins": the directory part, through the logins restore as it has always run (its own safety copy in the
//    logins folder first). A logins file from an earlier YoSched restores here too.
//  - "company": one company's section, through the company restore (D2): a company-safety copy first. The
//    company must be here and active. Its schedules that were DELETED when the file was made are not handed to
//    that restore (it would bring them back); they are listed, and "schedule" restores each one's data.
//  - "schedule": one schedule's data, exactly as its own backup file restores (its own safety copy first), into
//    the schedule with the same id, deleted here or not; its deleted state is left as it is.
// Company and schedule need a file made on THIS server (moving a company in from another server's file comes
// with the whole-server restore, slice E2).

import { decodeBackup, BackupFileError } from "./format";
import { validateDirectoryPayload, dirMigrations, type DirectoryPayload } from "./directory";
import { SERVER_BACKUP_KIND, validateServerBackup, type NotIncluded, type ServerBackup } from "./server-backup";
import type { Db } from "./engine";
import { dirPrisma } from "@/lib/directory/client";
import { NotServerAdminError, SessionEndedError, type ActorClaims } from "@/lib/directory/dir-write";
import { packageLoginIds, type CompanyPackage } from "@/lib/directory/company-package";
import { checkCompanyRestore, restoreCompanyBackup, type ErasedChoice, type RestoreResult, type RestoreSummary } from "@/lib/directory/company-restore";
import { runInSchedule } from "@/lib/schedule-context";
import { withRestoreFence } from "@/lib/write-gate";

export class ServerRestoreError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "ServerRestoreError"; }
}

export const OTHER_SERVER = "This file is from another server. From it you can restore the sign-ins here; moving a company in from another server's backup comes with the whole-server restore.";
export const LOGINS_ONLY = "This is a logins backup: it holds sign-ins only. Restore it as Sign-ins and server settings.";
export const NOT_HERE = "This schedule isn't on this server: rebuild from this file first (Server maintenance, Rebuild from a server or logins backup), then restore it.";
export const ERASED_HERE = "This schedule was erased on this server, so its data can't go back into it.";

type Opened = { kind: "server"; file: ServerBackup } | { kind: "logins"; directory: DirectoryPayload };
type Common = { bytes: Buffer; passphrase: string; keyFile: Buffer | null; actor: ActorClaims };

const dirDb = (): Db => ({
  query: <T>(sql: string, ...params: unknown[]) => dirPrisma().$queryRawUnsafe<T[]>(sql, ...params),
  exec: (sql: string, ...params: unknown[]) => dirPrisma().$executeRawUnsafe(sql, ...params),
});

/** The actor's session still holds and they are a Server Admin (a fresh read). */
async function requireServerAdmin(actor: ActorClaims): Promise<void> {
  const [me] = await dirPrisma().$queryRawUnsafe<{ sv: number; sa: boolean; ep: string | null }[]>(
    `SELECT l."sessionVersion" AS sv, l."isServerAdmin" AS sa, (SELECT "epoch" FROM yosched_dir."auth_state" WHERE "id" = 'default') AS ep
       FROM yosched_dir."logins" l WHERE l."id" = $1`, actor.loginId);
  if (!me || me.sv !== actor.sv || !me.ep || me.ep !== actor.ep) throw new SessionEndedError();
  if (!me.sa) throw new NotServerAdminError();
}

async function thisServer(): Promise<{ id: string; name: string }> {
  const row = await dirPrisma().serverSettings.findUnique({ where: { id: "default" }, select: { serverId: true, serverName: true } });
  if (!row) throw new Error("internal: the server settings row is missing");
  return { id: row.serverId, name: row.serverName };
}

/** Decode (the passphrase, or an automatic file's key file and its passphrase) and check the whole file. */
async function open(o: Common): Promise<Opened> {
  const decoded = await decodeBackup(o.bytes, o.passphrase, { keyFile: o.keyFile }); // CPU work, before any lock
  const applied = await dirMigrations(dirDb());
  if (decoded && typeof decoded === "object" && (decoded as { kind?: unknown }).kind === SERVER_BACKUP_KIND) {
    return { kind: "server", file: validateServerBackup(decoded, applied) };
  }
  return { kind: "logins", directory: validateDirectoryPayload(decoded, applied) }; // any other file: its own sentence
}

// --- What a file holds, against this server ---

/** Where a company or schedule of the file stands here. "busy": being made or rebuilt. */
export type HereState = "active" | "deleted" | "erased" | "absent" | "busy";
export type ServerFileSummary = {
  kind: "server" | "logins";
  sameServer: boolean;
  server: { id: string; name: string } | null;
  createdAt: string;
  appVersion: string;
  signIns: number;
  companies: {
    id: string; slug: string; name: string; deletedThen: boolean; here: HereState;
    schedules: { id: string; slug: string; name: string; deletedThen: boolean; here: HereState }[];
    notIncluded: Omit<NotIncluded, "companyId">[];
  }[];
  /** With companyId: what restoring that company's section would do (the company restore's own check). */
  company?: RestoreSummary & { deletedThen: { id: string; slug: string; name: string }[] };
};

async function hereStates(): Promise<{ companies: Map<string, HereState>; schedules: Map<string, HereState> }> {
  const cs = await dirPrisma().company.findMany({ select: { id: true, status: true, deletedAt: true } });
  const ss = await dirPrisma().schedule.findMany({ select: { id: true, status: true, deletedAt: true } });
  const state = (r: { status: string; deletedAt: Date | null }, ready: string): HereState =>
    r.status === "erased" ? "erased" : r.status !== ready ? "busy" : r.deletedAt ? "deleted" : "active";
  return {
    companies: new Map(cs.map((r) => [r.id, state(r, "active")])),
    schedules: new Map(ss.map((r) => [r.id, state(r, "ready")])),
  };
}

/** Which schedules of a company's section were deleted when the file was made, and the section without them
 *  (and without the people only they name, so the company restore's own check holds). */
function activeThen(file: ServerBackup, sec: CompanyPackage): { pkg: CompanyPackage; deletedThen: { id: string; slug: string; name: string }[] } {
  const deleted = new Set(file.directory.directory!.schedules.filter((s) => s.deletedAt).map((s) => s.id));
  const keep = sec.schedules.filter((s) => !deleted.has(s.id!));
  const named = packageLoginIds(sec.companyAdmins, keep);
  return {
    pkg: { ...sec, schedules: keep, logins: sec.logins.filter((l) => named.has(l.id)) },
    deletedThen: sec.schedules.filter((s) => deleted.has(s.id!)).map((s) => ({ id: s.id!, slug: s.slug, name: s.name })),
  };
}

/** Check a file, changing nothing: what it holds and where each part stands here. */
export async function checkServerFile(o: Common & { companyId?: string; choices?: Record<string, ErasedChoice> }): Promise<ServerFileSummary> {
  await requireServerAdmin(o.actor);
  const f = await open(o);
  const me = await thisServer();
  if (f.kind === "logins") {
    const d = f.directory;
    return { kind: "logins", sameServer: d.server?.id === me.id, server: d.server ? { id: d.server.id, name: d.server.name } : null,
      createdAt: d.createdAt, appVersion: d.appVersion, signIns: d.tables.logins.length, companies: [] };
  }
  const file = f.file;
  const meta = file.directory.directory!;
  const here = await hereStates();
  const coDeleted = new Map(meta.companies.map((c) => [c.id, !!c.deletedAt]));
  const scDeleted = new Map(meta.schedules.map((s) => [s.id, !!s.deletedAt]));
  const out: ServerFileSummary = {
    kind: "server", sameServer: file.server.id === me.id, server: file.server, createdAt: file.createdAt, appVersion: file.appVersion,
    signIns: file.directory.tables.logins.length,
    companies: file.companies.map((c) => ({
      id: c.company.id!, slug: c.company.slug, name: c.company.name, deletedThen: coDeleted.get(c.company.id!) === true,
      here: here.companies.get(c.company.id!) ?? "absent",
      schedules: c.schedules.map((s) => ({ id: s.id!, slug: s.slug, name: s.name, deletedThen: scDeleted.get(s.id!) === true, here: here.schedules.get(s.id!) ?? "absent" })),
      notIncluded: file.notIncluded.filter((n) => n.companyId === c.company.id).map(({ companyId: _c, ...n }) => n),
    })),
  };
  if (o.companyId) {
    const { pkg, deletedThen } = companyPart(file, me.id, o.companyId, here.companies.get(o.companyId) ?? "absent");
    out.company = { ...(await checkCompanyRestore({ companyId: o.companyId, actor: o.actor, passphrase: o.passphrase, bytes: Buffer.alloc(0), decoded: pkg, choices: o.choices, requireServerAdmin: true })), deletedThen };
  }
  return out;
}

function companyPart(file: ServerBackup, serverId: string, companyId: string, here: HereState): ReturnType<typeof activeThen> {
  if (file.server.id !== serverId) throw new ServerRestoreError(OTHER_SERVER, 409);
  const sec = file.companies.find((c) => c.company.id === companyId);
  if (!sec) throw new ServerRestoreError("This file has no section for that company.", 404);
  if (here === "deleted") throw new ServerRestoreError("This company is deleted here: bring it back from Deleted first (Admin › Companies), then restore it. Or restore its schedules one at a time.", 409);
  if (here === "erased") throw new ServerRestoreError("This company was erased on this server, so its data can't go back into it.", 409);
  if (here !== "active") throw new ServerRestoreError("This company isn't on this server: rebuild from this file first (Server maintenance), then restore it.", 409);
  return activeThen(file, sec);
}

// --- Restoring one part ---

export type ServerRestoreResult =
  | ({ part: "signins" } & Awaited<ReturnType<typeof import("./service").restoreDirectory>>)
  | ({ part: "company" } & RestoreResult & { deletedThen: { id: string; slug: string; name: string }[] })
  | { part: "schedule"; scheduleId: string; counts: Record<string, number>; safetyFile: string | null; deleted: boolean };

export type ServerRestoreInput = Common & (
  | { part: "signins" }
  | { part: "company"; companyId: string; choices?: Record<string, ErasedChoice> }
  | { part: "schedule"; scheduleId: string }
);

export async function restoreServerPart(o: ServerRestoreInput): Promise<ServerRestoreResult> {
  await requireServerAdmin(o.actor);
  const f = await open(o);
  if (o.part === "signins") {
    const { restoreDirectory } = await import("./service");
    const decoded = f.kind === "server" ? f.file.directory : f.directory;
    return { part: "signins", ...(await restoreDirectory(o.bytes, o.passphrase, o.keyFile, o.actor, decoded)) };
  }
  if (f.kind !== "server") throw new ServerRestoreError(LOGINS_ONLY, 400);
  const file = f.file;
  const me = await thisServer();
  if (o.part === "company") {
    const here = (await hereStates()).companies.get(o.companyId) ?? "absent";
    const { pkg, deletedThen } = companyPart(file, me.id, o.companyId, here);
    const r = await restoreCompanyBackup({ companyId: o.companyId, actor: o.actor, passphrase: o.passphrase, bytes: Buffer.alloc(0), decoded: pkg, choices: o.choices, requireServerAdmin: true });
    return { part: "company", ...r, deletedThen };
  }
  if (file.server.id !== me.id) throw new ServerRestoreError(OTHER_SERVER, 409);
  const sec = file.companies.find((c) => c.schedules.some((s) => s.id === o.scheduleId));
  const saved = sec?.schedules.find((s) => s.id === o.scheduleId);
  if (!sec || !saved) {
    if (file.notIncluded.some((n) => n.scheduleId === o.scheduleId)) throw new ServerRestoreError("This file has no data for that schedule: it was being made, imported or rebuilt when the file was made.", 409);
    throw new ServerRestoreError("This file has no data for that schedule.", 404);
  }
  const { restoreBackup } = await import("./service");
  // Under the restore fence (reentrant: restoreBackup takes it again): the row is read, and the actor checked,
  // while no other restore, delete or erase can run.
  return withRestoreFence(async () => {
    await requireServerAdmin(o.actor);
    const row = await dirPrisma().schedule.findUnique({ where: { id: o.scheduleId }, select: { status: true, schemaName: true, companyId: true, deletedAt: true } });
    if (!row) throw new ServerRestoreError(NOT_HERE, 409);
    if (row.status === "erased") throw new ServerRestoreError(ERASED_HERE, 409);
    if (row.status !== "ready") throw new ServerRestoreError("This schedule is being made or rebuilt here. Finish that first, then restore it.", 409);
    if (row.companyId !== sec.company.id) throw new ServerRestoreError("This schedule belongs to another company here than in the file.", 409);
    const r = await runInSchedule({ id: o.scheduleId, schemaName: row.schemaName }, () => restoreBackup(Buffer.alloc(0), o.passphrase, "replace", null, saved.backup));
    return { part: "schedule" as const, scheduleId: o.scheduleId, counts: r.counts, safetyFile: r.safetyFile, deleted: row.deletedAt !== null };
  });
}

export { BackupFileError };
