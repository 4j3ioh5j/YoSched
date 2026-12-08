// Card #753 slice E1: restore from a server file (src/lib/backup/server-backup.ts) on Admin › Server, one part
// at a time, a Server Admin only (slice F widens who may restore at each level):
//  - "signins": the directory part, through the logins restore as it has always run (its own safety copy in the
//    logins folder first). A logins file from an earlier YoSched restores here too.
//  - "company": one company's section, through the company restore (D2): a company-safety copy first. The
//    company must be here and active. Its schedules that were DELETED when the file was made are not handed to
//    that restore (it would bring them back); they are listed, and "schedule" restores each one's data.
//  - "schedule": one schedule's data, exactly as its own backup file restores (its own safety copy first), into
//    the schedule with the same id, deleted here or not; its deleted state is left as it is.
// Company and schedule need a file made on THIS server.
// Card #753 E2 (PLAN approved #5186, _scratch/plan-753-e2.md):
//  - "server": the WHOLE server from a file of this server, under one restore fence and one provisioning lock:
//    the caller checked once (a RunAuthority), a complete server safety copy (server-safety folder), the sign-ins,
//    the companies and schedules missing here made with the file's ids, every saved schedule's data, and what was
//    made after the file moved to Deleted. "Put the server back" is the same run from a kept safety copy.
//  - "fill": every schedule here with no staff and no shifts filled from a file of this server (after a rebuild).
//  - "move": one company's section, from this server's file or ANOTHER's, imported as a NEW company (D1).

import { decodeBackup, BackupFileError } from "./format";
import { validateDirectoryPayload, dirMigrations, type DirectoryPayload } from "./directory";
import { SERVER_BACKUP_KIND, validateServerBackup, type NotIncluded, type ServerBackup } from "./server-backup";
import type { Db } from "./engine";
import { dirPrisma } from "@/lib/directory/client";
import { NotServerAdminError, SERVER_ADMINS_LOCK_SQL, SessionEndedError, type ActorClaims } from "@/lib/directory/dir-write";
import { DELETE_SQL } from "@/lib/directory/delete";
import { packageLoginIds, type CompanyPackage } from "@/lib/directory/company-package";
import { checkCompanyRestore, restoreCompanyBackup, type ErasedChoice, type RestoreResult, type RestoreSummary } from "@/lib/directory/company-restore";
import { runInSchedule } from "@/lib/schedule-context";
import { withRestoreFence, whileMoving } from "@/lib/write-gate";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { encodeBackup } from "./format";
import { backupRoot } from "./root";
import { listBackupFolder, removeFiles, writeAtomic, cleanPartials } from "./files";
import { planSafetyPrune, SAFETY_RE } from "./auto";
import { buildServerBackup, encodeServerBackup } from "./server-backup";
import { issueRunAuthority, type RunAuthority } from "./run-authority";
import { clearMailPasswords, importCompanyPackage, type CompanyImportResult } from "@/lib/directory/company-package";
import { lockProvisioning, unlockProvisioning } from "@/lib/directory/provision-lock";
import { provisioningClient, PROVISION_TIMEOUT_MS } from "@/lib/directory/provision";
import { rebuildInRun } from "@/lib/directory/rebuild";
import { forgetScheduleList } from "@/lib/directory/schedules";
import type { Client } from "pg";

export class ServerRestoreError extends Error {
  constructor(message: string, readonly status: number) { super(message); this.name = "ServerRestoreError"; }
}

export const OTHER_SERVER = "This file is from another server. From it you can restore the sign-ins here, or move one of its companies in as a new company.";
export const OTHER_SERVER_WHOLE = "This file is from another server. Set up a fresh install with it, or move its companies in one at a time.";
export const LOCKED_OUT = "You would be locked out: in this file you are not a server administrator who can sign in. Ask one who is to restore it.";
export const BAD_SAFETY_NAME = "Choose one of this server's safety copies.";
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
  | { part: "schedule"; scheduleId: string; counts: Record<string, number>; safetyFile: string | null; deleted: boolean }
  | ({ part: "server" } & WholeResult)
  | { part: "fill"; filled: string[]; skipped: Skipped[] }
  | ({ part: "move" } & CompanyImportResult);

export type ServerRestoreInput = Common & (
  | { part: "signins" }
  | { part: "company"; companyId: string; choices?: Record<string, ErasedChoice> }
  | { part: "schedule"; scheduleId: string }
  /** safetyName: "Put the server back" from a safety copy kept on this server (bytes unused). */
  | { part: "server"; safetyName?: string }
  | { part: "fill" }
  | { part: "move"; companyId: string; name: string; slug: string; withAccess: boolean }
);

export async function restoreServerPart(o: ServerRestoreInput, hooks: RunHooks = {}): Promise<ServerRestoreResult> {
  await requireServerAdmin(o.actor);
  let source: string | undefined;
  if (o.part === "server" && o.safetyName !== undefined) {
    source = safetyName(o.safetyName);
    try { o = { ...o, bytes: await readFile(path.join(serverSafetyDir(), source)) }; } catch { throw new ServerRestoreError(BAD_SAFETY_NAME, 400); }
  }
  const f = await open(o);
  if (o.part === "server" || o.part === "fill" || o.part === "move") {
    if (f.kind !== "server") throw new ServerRestoreError(LOGINS_ONLY, 400);
    if (o.part === "server") return { part: "server", ...(await wholeServer(f.file, o.passphrase, o.actor, source, hooks)) };
    if (o.part === "fill") return { part: "fill", ...(await fillEvery(f.file, o.passphrase, o.actor, hooks)) };
    return { part: "move", ...(await moveIn(f.file, o)) };
  }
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
    // Card #613 3a: one schedule of a company frozen for its move is never restored (423).
    const { refuseIfCompanyMoving } = await import("@/lib/directory/company-moves");
    await refuseIfCompanyMoving(row.companyId);
    const r = await runInSchedule({ id: o.scheduleId, schemaName: row.schemaName }, () => restoreBackup(Buffer.alloc(0), o.passphrase, "replace", null, saved.backup, { serverSettings: true }));
    return { part: "schedule" as const, scheduleId: o.scheduleId, counts: r.counts, safetyFile: r.safetyFile, deleted: row.deletedAt !== null };
  });
}

// --- Card #753 E2: the whole server, fill, move in ---

export type RunHooks = {
  /** Tests: before each schedule's data is restored (the whole run, fill and the one-step first run). */
  beforeSchedule?: (scheduleId: string) => Promise<void>;
  /** Tests (card #788): Fill, after its first check of the caller, before it waits for the restore fence. */
  beforeFence?: () => Promise<void>;
  /** Tests: the safety copy's size bound. */
  maxBytes?: number;
};
type Skipped = { id: string; name: string; reason: string };
export type WholeResult = {
  safetyFile: string;
  replaced: string[];
  made: string[];
  movedToDeleted: { companies: string[]; schedules: string[] };
  leftOut: (Skipped & { kind: "company" | "schedule" })[];
};

/** A run that stopped after it started writing: the safety copy that puts the server back. */
export class ServerRunError extends Error {
  readonly status = 500;
  constructor(message: string, readonly safetyFile: string) { super(message); this.name = "ServerRunError"; }
}

/** The server's safety copies made before a whole-server restore (never the logins folder: other names, other files). */
export function serverSafetyDir(): string {
  return path.join(backupRoot(), "server-safety");
}

/** A kept safety copy's name: exactly the safety-copy pattern, no path parts. */
function safetyName(name: string): string {
  if (typeof name !== "string" || name !== path.basename(name) || !SAFETY_RE.test(name)) throw new ServerRestoreError(BAD_SAFETY_NAME, 400);
  return name;
}

/** Names of the kept server safety copies, newest first. */
export async function listServerSafety(): Promise<string[]> {
  return (await listBackupFolder(serverSafetyDir()).catch(() => [] as string[])).filter((n) => SAFETY_RE.test(n)).sort().reverse();
}

const LEFT = {
  erasedSchedule: "it was erased on this server: restore its company with One company and choose a new address for it",
  erasedCompany: "it was erased on this server: move it in as a new company",
  busy: "it is being made or rebuilt here: finish or discard it (Admin › Companies), then restore it with One schedule",
  noData: "this file has no data for it (it was being made, imported or rebuilt when the file was made)",
};

/** Every saved schedule of the file whose same-id schedule here is ready (deleted or not): its data from the file,
 *  in id order, under the restore fence taken again (re-entrant: it takes the gates of schedules made since the
 *  outer fence started, ids ascending, and holds them to the end). mode "fill": only those with no staff and no
 *  shifts. Each schedule commits on its own. recheck (card #788): runs first under the fence, before anything is
 *  read or written: Fill's caller, checked again once no restore, delete or sign-in change can run beside it. */
export async function restoreSavedSchedules(file: ServerBackup, passphrase: string, mode: "replace" | "fill", safety: boolean, hooks: RunHooks,
  recheck?: () => Promise<void>): Promise<{ done: string[]; skipped: (Skipped & { kind: "schedule" })[] }> {
  const { restoreBackup, HasDataError } = await import("./service");
  return withRestoreFence(async () => {
    await recheck?.();
    const done: string[] = [];
    const skipped: (Skipped & { kind: "schedule" })[] = [];
    const saved = file.companies.flatMap((c) => c.schedules.map((s) => ({ ...s, companyId: c.company.id! }))).sort((a, b) => (a.id! < b.id! ? -1 : 1));
    for (const s of saved) {
      const row = await dirPrisma().schedule.findUnique({ where: { id: s.id! }, select: { status: true, schemaName: true, companyId: true } });
      if (!row) { skipped.push({ kind: "schedule", id: s.id!, name: s.name, reason: NOT_HERE }); continue; }
      if (row.status === "erased") { skipped.push({ kind: "schedule", id: s.id!, name: s.name, reason: LEFT.erasedSchedule }); continue; }
      if (row.status !== "ready") { skipped.push({ kind: "schedule", id: s.id!, name: s.name, reason: LEFT.busy }); continue; }
      if (row.companyId !== s.companyId) { skipped.push({ kind: "schedule", id: s.id!, name: s.name, reason: "it belongs to another company here than in the file" }); continue; }
      await hooks.beforeSchedule?.(s.id!);
      try {
        // Card #613 3a: a whole-server replace or fill (and first run's fill of rebuilt schedules) is a recovery: it
        // restores what the file holds, whatever move it carries.
        await runInSchedule({ id: s.id!, schemaName: row.schemaName }, () => whileMoving("recovery", () =>
          restoreBackup(Buffer.alloc(0), passphrase, "replace", null, s.backup, { requireNoData: mode === "fill", safety, serverSettings: true })));
        done.push(s.id!);
      } catch (e) {
        if (mode === "fill" && e instanceof HasDataError) { skipped.push({ kind: "schedule", id: s.id!, name: s.name, reason: e.message }); continue; }
        throw e;
      }
    }
    return { done, skipped };
  });
}

/** The provisioning lock on its own connection, held for a whole run (busy: 503, nothing written). */
async function withProvisioning<T>(limitMs: number, fn: (c: Client) => Promise<T>): Promise<T> {
  const c = await provisioningClient();
  const timer = setTimeout(() => { void c.end().catch(() => {}); }, limitMs);
  try {
    try { await lockProvisioning(c, "60s"); } catch (e) {
      if ((e as { code?: string }).code === "55P03") throw new ServerRestoreError("Another restore, import or rebuild is running. Try again in a minute.", 503);
      throw e;
    }
    await c.query(`SET lock_timeout = '15s'; SET statement_timeout = '120s'`);
    return await fn(c);
  } finally {
    clearTimeout(timer);
    await unlockProvisioning(c).catch(() => {});
    await c.end().catch(() => {});
    forgetScheduleList();
  }
}

/** Make what is missing and fill every saved schedule: a whole-server run's steps d and e, and the one-step first
 *  run's (card #753 E2). The caller holds the restore fence and `c`'s provisioning lock. */
export async function makeAndFill(c: Client, authority: RunAuthority, file: ServerBackup, passphrase: string, safety: boolean, hooks: RunHooks):
  Promise<{ made: string[]; replaced: string[]; skipped: (Skipped & { kind: "company" | "schedule" })[] }> {
  const rb = await rebuildInRun(c, authority, file.directory);
  forgetScheduleList();
  if (rb.error) throw new Error(`Making schedule ${rb.unfinished[0]} failed: ${rb.error}`);
  const data = await restoreSavedSchedules(file, passphrase, "replace", safety, hooks);
  return { made: rb.done, replaced: data.done, skipped: data.skipped };
}

/** Card #753 E2: first run in one step. restoreFirstRun has committed the file's sign-ins (setupDoneAt with them)
 *  under its restore fence, still held: every company and schedule of the file is made with its id and filled. A
 *  failure here leaves setup closed with sign-in working; Whole server from the same file finishes it. */
export async function finishFirstRun(file: ServerBackup, passphrase: string, hooks: RunHooks): Promise<{ made: string[]; replaced: string[] }> {
  const n = file.companies.reduce((k, x) => k + x.schedules.length, 0);
  try {
    return await withProvisioning(PROVISION_TIMEOUT_MS * Math.max(1, n + 1), async (c) => {
      const { made, replaced } = await makeAndFill(c, issueRunAuthority(null, "Setup"), file, passphrase, false, hooks);
      return { made, replaced };
    });
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    console.error(`[backup] first run from a server file stopped after the sign-ins: ${why}`);
    const { BackupConflictError } = await import("./format");
    throw new BackupConflictError(`Setup stopped part-way (${why}). The sign-ins are restored: sign in and restore Whole server from the same file (Admin › Server) to finish.`);
  }
}

async function wholeServer(file: ServerBackup, passphrase: string, actor: ActorClaims, source: string | undefined, hooks: RunHooks): Promise<WholeResult> {
  const me = await thisServer();
  if (file.server.id !== me.id) throw new ServerRestoreError(OTHER_SERVER_WHOLE, 409);
  // The logins restore keeps its rule (card #753 slice B): the caller remains a server administrator who can sign in.
  const mine = file.directory.tables.logins.find((l) => (l as { id?: unknown }).id === actor.loginId) as { isServerAdmin?: unknown; email?: unknown; passwordHash?: unknown } | undefined;
  if (!mine || mine.isServerAdmin !== true || !mine.email || !mine.passwordHash) throw new ServerRestoreError(LOCKED_OUT, 409);
  const { replaceDirectoryInRun } = await import("./service");
  const n = file.companies.reduce((k, x) => k + x.schedules.length, 0);
  return withRestoreFence(() => withProvisioning(PROVISION_TIMEOUT_MS * Math.max(1, n + 1), async (c) => {
    // a. The caller, once (no step after c may look at a session: c ends every session).
    await requireServerAdmin(actor);
    const who = await dirPrisma().login.findUnique({ where: { id: actor.loginId }, select: { name: true } });
    const authority = issueRunAuthority(actor.loginId, who?.name ?? "Server Admin");
    const leftOut = await leftOutOf(file);
    // b. The complete safety copy of the server as it is now (the builder, under this fence).
    const current = await buildServerBackup({ held: true, maxBytes: hooks.maxBytes });
    const bytes = await encodeServerBackup(() => encodeBackup(current, passphrase));
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const safetyFile = path.basename(await writeAtomic(serverSafetyDir(), `pre-restore-${stamp}.yosched-backup`, bytes));
    let step = "the sign-ins";
    try {
      // c. Sign-ins, sign-in rules, Server Admins, company admins, names, addresses, deleted states, tombstones.
      await replaceDirectoryInRun(file.directory, actor);
      // d + e. Missing companies and schedules made with the file's ids; every saved schedule's data.
      step = "making and filling the schedules";
      const r = await makeAndFill(c, authority, file, passphrase, false, hooks);
      // f. Made after this file: moved to Deleted.
      step = "moving what was made after this backup to Deleted";
      const moved = await moveMadeAfter(file);
      for (const sk of r.skipped) if (!leftOut.some((x) => x.id === sk.id)) leftOut.push(sk);
      // After success only, keeping the copy just made and the copy this run restored from (review r1 C2).
      await pruneServerSafety(safetyFile, source);
      console.log(`[backup] whole server restored from a server file: ${r.replaced.length} schedules, ${r.made.length} made, ${moved.schedules.length} moved to Deleted`);
      return { safetyFile, replaced: r.replaced, made: r.made, movedToDeleted: moved, leftOut };
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      console.error(`[backup] whole server restore stopped at ${step}: ${why}`);
      throw new ServerRunError(`The restore stopped at ${step}: ${why}. Parts of the server may already be restored. Put the server back with the safety copy ${safetyFile}.`, safetyFile);
    }
  }));
}

/** What the run leaves out, and the way back for each. */
async function leftOutOf(file: ServerBackup): Promise<(Skipped & { kind: "company" | "schedule" })[]> {
  const here = await hereStates();
  const out: (Skipped & { kind: "company" | "schedule" })[] = [];
  for (const c of file.companies) {
    if (here.companies.get(c.company.id!) === "erased") { out.push({ kind: "company", id: c.company.id!, name: c.company.name, reason: LEFT.erasedCompany }); continue; }
    for (const s of c.schedules) {
      const h = here.schedules.get(s.id!);
      if (h === "erased") out.push({ kind: "schedule", id: s.id!, name: s.name, reason: LEFT.erasedSchedule });
      else if (h === "busy") out.push({ kind: "schedule", id: s.id!, name: s.name, reason: LEFT.busy });
    }
  }
  for (const x of file.notIncluded) out.push({ kind: "schedule", id: x.scheduleId, name: x.name, reason: LEFT.noData });
  return out;
}

/** Companies and ready schedules here that the file doesn't name (made after it): moved to Deleted, data kept. Never
 *  the first schedule in the shared storage. A usable server administrator must remain (as every delete checks). */
// Its own directory transaction (like service.ts's restores): it runs only inside the whole-server run, which holds
// the restore fence (the directory gate and every schedule's gate, exclusive) and the provisioning lock.
async function moveMadeAfter(file: ServerBackup): Promise<{ companies: string[]; schedules: string[] }> {
  const meta = file.directory.directory!;
  const inFile = { companies: new Set(meta.companies.map((c) => c.id)), schedules: new Set([...meta.schedules.map((s) => s.id), ...file.notIncluded.map((x) => x.scheduleId)]) };
  const r = await dirPrisma().$transaction(async (tx) => {
    await tx.$executeRawUnsafe(`LOCK TABLE yosched_dir."schedules" IN ROW EXCLUSIVE MODE`);
    await tx.$executeRawUnsafe(`LOCK TABLE yosched_dir."companies" IN ROW EXCLUSIVE MODE`);
    const cos = (await tx.$queryRawUnsafe<{ id: string }[]>(`SELECT "id" FROM yosched_dir."companies" WHERE "status" = 'active' AND "deletedAt" IS NULL ORDER BY "id" FOR UPDATE`))
      .map((x) => x.id).filter((id) => !inFile.companies.has(id));
    const scs = (await tx.$queryRawUnsafe<{ id: string; companyId: string }[]>(`SELECT "id", "companyId" FROM yosched_dir."schedules" WHERE "status" = 'ready' AND "deletedAt" IS NULL AND "schemaName" <> 'public' ORDER BY "id" FOR UPDATE`))
      .filter((x) => !inFile.schedules.has(x.id) || cos.includes(x.companyId));
    // The same statements a delete runs (src/lib/directory/delete.ts): a company's own schedules go with it
    // (deletedWithCompany, every state but erased); then the server-admins lock and the check LAST.
    for (const id of cos) {
      await tx.$executeRawUnsafe(DELETE_SQL.deleteCompany, id);
      await tx.$executeRawUnsafe(DELETE_SQL.deleteCompanySchedules, id);
    }
    for (const x of scs) if (!cos.includes(x.companyId)) await tx.$executeRawUnsafe(DELETE_SQL.deleteSchedule, x.id);
    await tx.$executeRawUnsafe(SERVER_ADMINS_LOCK_SQL);
    await tx.$executeRawUnsafe(DELETE_SQL.assert);
    return { companies: cos, schedules: scs.map((x) => x.id) };
  }, { timeout: 60_000, maxWait: 15_000 });
  forgetScheduleList();
  return r;
}

async function pruneServerSafety(made: string, source: string | undefined): Promise<void> {
  try {
    const keep = (await dirPrisma().$queryRawUnsafe<{ k: number }[]>(`SELECT "keepSafety" AS k FROM yosched_dir."server_backup_settings" WHERE "id" = 'default'`))[0]?.k ?? 10;
    const dir = serverSafetyDir();
    await removeFiles(dir, planSafetyPrune(await listBackupFolder(dir), keep, made, source ? [source] : []));
    await cleanPartials(dir).catch(() => {});
  } catch (e) {
    console.error(`[backup] old server safety copies couldn't be removed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function fillEvery(file: ServerBackup, passphrase: string, actor: ActorClaims, hooks: RunHooks): Promise<{ filled: string[]; skipped: Skipped[] }> {
  const me = await thisServer();
  if (file.server.id !== me.id) throw new ServerRestoreError(OTHER_SERVER, 409);
  await hooks.beforeFence?.();
  // Card #788: the caller may have been signed out or demoted while Fill waited for the fence; checked again inside it.
  const r = await restoreSavedSchedules(file, passphrase, "fill", true, hooks, () => requireServerAdmin(actor));
  return { filled: r.done, skipped: r.skipped.map(({ kind: _k, ...x }) => x) };
}

/** One company's section as a NEW company (D1's import): this server's file or another's. The SMTP password,
 *  kept in a server file, is cleared (a secret of the server that made it). Schedules deleted when the file was
 *  made arrive in Deleted. */
async function moveIn(file: ServerBackup, o: Common & { companyId: string; name: string; slug: string; withAccess: boolean }): Promise<CompanyImportResult> {
  const sec = file.companies.find((c) => c.company.id === o.companyId);
  if (!sec) throw new ServerRestoreError("This file has no section for that company.", 404);
  const moved = JSON.parse(JSON.stringify(sec)) as CompanyPackage;
  for (const s of moved.schedules) clearMailPasswords(s.backup.tables);
  const deletedThen = new Map(file.directory.directory!.schedules.filter((s) => s.deletedAt && sec.schedules.some((x) => x.id === s.id)).map((s) => [s.id, String(s.deletedAt)]));
  const who = await dirPrisma().login.findUnique({ where: { id: o.actor.loginId }, select: { name: true } });
  return importCompanyPackage({ bytes: Buffer.alloc(0), passphrase: o.passphrase, decoded: moved, deletedThen, name: o.name, slug: o.slug, withAccess: o.withAccess,
    importer: { loginId: o.actor.loginId, name: who?.name ?? "Server Admin" } });
}

export { BackupFileError };
