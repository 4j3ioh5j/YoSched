import { dirPrisma } from "./client";
import { dirWrite, type ActorClaims } from "./dir-write";
import { forgetScheduleList, getSchedule, scheduleListStubbed, type ScheduleRow } from "./schedules";
import { COMPANY_ONLY_RESERVED, RESERVED_SEGMENTS, SLUG_RE } from "../address";
import { movedCompanyHref } from "../other-server-href";
import { CompanyMovingError, type MoveTarget } from "./moving-errors";
export { CompanyMovingError, movingSentence, type MoveTarget } from "./moving-errors";

// Card #613 slice 3a: freezing a company for its move to another server (PLAN, approved in review #5376).
//
// One table lock decides the order: yosched_dir.company_moves.
//   - Every guarded directory writer takes it ROW EXCLUSIVE inside its own transaction, then reads the company's
//     row (assertCompanyNotMoving). These writers never conflict with each other.
//   - A freeze, an unfreeze (and, slice 3c, a switch and its undo) take it SHARE ROW EXCLUSIVE.
// So a freeze waits for every guarded write already in flight, and every guarded write that starts after it
// waits for the freeze to commit and then sees the row. In dirWrite's plan it comes after the schedules SHARE
// lock and the schedule-table locks, before the companies and login rows (dir-write.ts); writers outside dirWrite
// take it at the same point of their own order.
//
// Schedule data is guarded in src/lib/prisma.ts (assertScheduleWritable, write-gate.ts): the state is read once
// per gate acquisition, after the gate is held, and a freeze drains every gate of the company first.
//
// No foreign key and no trigger (see the migration): a row whose company is not here is ignored by every reader.

export const COMPANY_MOVES_GUARD_LOCK_SQL = `LOCK TABLE yosched_dir."company_moves" IN ROW EXCLUSIVE MODE`;
export const COMPANY_MOVES_CHANGE_LOCK_SQL = `LOCK TABLE yosched_dir."company_moves" IN SHARE ROW EXCLUSIVE MODE`;

/** The caller's transaction: a pg client or a Prisma transaction client. A lock statement returns no rows, so it
 *  runs as exec (Prisma's query form refuses a statement without a result). */
export type MoveSql = { exec: (sql: string) => Promise<unknown>; query: (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]> };
export const viaClient = (c: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }): MoveSql => ({
  exec: (sql) => c.query(sql),
  query: async (sql, params) => (await c.query(sql, params)).rows as Record<string, unknown>[],
});
export const viaTx = (tx: { $queryRawUnsafe: (sql: string, ...p: unknown[]) => Promise<unknown>; $executeRawUnsafe: (sql: string, ...p: unknown[]) => Promise<number> }): MoveSql => ({
  exec: (sql) => tx.$executeRawUnsafe(sql),
  query: async (sql, params) => (await tx.$queryRawUnsafe(sql, ...params)) as Record<string, unknown>[],
});

export const MOVE_OF_COMPANY_SQL = `SELECT m."toName", m."toAddress" FROM yosched_dir."company_moves" m
  JOIN yosched_dir."companies" c ON c."id" = m."companyId" WHERE m."companyId" = $1`;

/** Inside a guarded directory writer's transaction: take the lock (ROW EXCLUSIVE), then refuse (423) while the
 *  company is frozen. A company that is not here (being made, or gone) is never frozen. */
export async function assertCompanyNotMoving(sql: MoveSql, companyId: string): Promise<void> {
  await sql.exec(COMPANY_MOVES_GUARD_LOCK_SQL);
  const row = (await sql.query(MOVE_OF_COMPANY_SQL, [companyId]))[0];
  if (row) throw new CompanyMovingError({ toName: String(row.toName), toAddress: String(row.toAddress) });
}

// Tests whose schedule list stands in for the directory (setScheduleLoaderForTests): the moves by company id.
const g = globalThis as unknown as { __yoschedMovesForTests?: Map<string, MoveTarget> | null };
export function setMovesForTests(moves: Map<string, MoveTarget> | null): void {
  g.__yoschedMovesForTests = moves;
}

/** The move of the schedule's company, read FRESH (never cached across requests); null when it is not frozen. */
export async function moveForSchedule(scheduleId: string): Promise<MoveTarget | null> {
  if (scheduleListStubbed()) {
    const s = await getSchedule(scheduleId);
    return (s && g.__yoschedMovesForTests?.get(s.companyId)) || null;
  }
  const rows = await dirPrisma().$queryRawUnsafe<MoveTarget[]>(
    `SELECT m."toName", m."toAddress" FROM yosched_dir."schedules" s
       JOIN yosched_dir."company_moves" m ON m."companyId" = s."companyId" WHERE s."id" = $1`, scheduleId);
  return rows[0] ?? null;
}

/** The move of a company, read fresh; null when it is not frozen (or the company is not here). */
export async function moveForCompany(companyId: string): Promise<MoveTarget | null> {
  if (scheduleListStubbed()) return g.__yoschedMovesForTests?.get(companyId) ?? null;
  const rows = await dirPrisma().$queryRawUnsafe<MoveTarget[]>(MOVE_OF_COMPANY_SQL, companyId);
  return rows[0] ?? null;
}

// --- Freeze and unfreeze (server administrators) ---

/** A refusal the person can act on, with the status the route answers. */
export class MoveError extends Error {
  constructor(message: string, readonly status: 400 | 404 | 409) { super(message); this.name = "MoveError"; }
}
const CHOOSE = "Choose a company and a server from the list.";
const NO_COMPANY = "This company isn't here any more. Reload the page.";
const NO_SERVER = "That server is no longer in the list of other servers. Reload the page.";
const ALREADY = "This company is already frozen for a move. Reload the page.";
const BEING_MADE = "A schedule is being made in this company. Try again when it is ready.";
const CHANGED = "The company's schedules changed. Try again.";
const NOT_FROZEN = "This company isn't frozen. Reload the page.";
const SWITCHED = "This company was already switched to its new server. Undo the switch first.";
const STALE = "This move was changed since the page loaded. Reload the page.";

const idOk = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 64;

export type FreezeHooks = { /** Tests: once every gate of the company is held, before the directory write. */ afterDrain?: () => Promise<void> };

/** Freeze a company for its move to one of the other servers. Every gate of the company's schedules is taken
 *  exclusive first (id order, as the restore fence does): requests in flight finish, and none starts until the
 *  freeze has committed (a drain that takes over 60 s answers 503, writing nothing). Then one directory write, under
 *  the company_moves lock (SHARE ROW EXCLUSIVE): the company's schedules are read again and must be the set whose
 *  gates are held, none still being made. The caller holds the directory gate shared (dirRoute). */
export async function freezeCompany(actor: ActorClaims, input: { companyId: unknown; serverId: unknown }, hooks: FreezeHooks = {}): Promise<{ frozenAt: Date; updatedAt: Date }> {
  const { companyId, serverId } = input;
  if (!idOk(companyId) || !idOk(serverId)) throw new MoveError(CHOOSE, 400);
  const { gateFor } = await import("../write-gate");
  const scheduleSet = async (db: Pick<ReturnType<typeof dirPrisma>, "schedule">) =>
    db.schedule.findMany({ where: { companyId, status: { not: "erased" } }, select: { id: true, status: true }, orderBy: { id: "asc" } });
  const ids = (await scheduleSet(dirPrisma())).map((s) => s.id);
  const inner = async () => {
    await hooks.afterDrain?.();
    return dirWrite({ actor, requireServerAdmin: true, logins: [], moves: "change" }, async (tx) => {
      const co = await tx.company.findUnique({ where: { id: companyId }, select: { status: true, deletedAt: true } });
      if (!co || co.status !== "active" || co.deletedAt) throw new MoveError(NO_COMPANY, 404);
      const now = await scheduleSet(tx);
      if (now.some((s) => s.status === "provisioning" || s.status === "rebuilding")) throw new MoveError(BEING_MADE, 409);
      if (now.map((s) => s.id).join() !== ids.join()) throw new MoveError(CHANGED, 409);
      if (await tx.companyMove.findUnique({ where: { companyId }, select: { companyId: true } })) throw new MoveError(ALREADY, 409);
      const server = await tx.otherServer.findUnique({ where: { id: serverId }, select: { name: true, address: true } });
      if (!server) throw new MoveError(NO_SERVER, 404);
      return tx.companyMove.create({ data: { companyId, toName: server.name, toAddress: server.address }, select: { frozenAt: true, updatedAt: true } });
    });
  };
  const holdAll = (i: number): Promise<{ frozenAt: Date; updatedAt: Date }> =>
    (i === ids.length ? inner() : gateFor(ids[i]).exclusive(() => holdAll(i + 1)));
  return holdAll(0);
}

/** Unfreeze: the company is writable again. Refused once switched (slice 3c: undo the switch first), and when the
 *  move changed since the page loaded (its updatedAt). */
export async function unfreezeCompany(actor: ActorClaims, input: { companyId: unknown; updatedAt: unknown }): Promise<void> {
  const { companyId, updatedAt } = input;
  if (!idOk(companyId) || typeof updatedAt !== "string" || updatedAt.length > 40) throw new MoveError(CHOOSE, 400);
  await dirWrite({ actor, requireServerAdmin: true, logins: [], moves: "change" }, async (tx) => {
    const row = await tx.companyMove.findUnique({ where: { companyId }, select: { movedAt: true, updatedAt: true } });
    if (!row) throw new MoveError(NOT_FROZEN, 404);
    if (row.movedAt) throw new MoveError(SWITCHED, 409);
    if (row.updatedAt.toISOString() !== updatedAt) throw new MoveError(STALE, 409);
    await tx.companyMove.delete({ where: { companyId } });
  });
}

// --- The switch and its undo (slice 3c, server administrators) ---

const NOT_SWITCHED = "This company isn't switched. Reload the page.";
const ALREADY_SWITCHED = "This company was already switched to its new server. Reload the page.";
const BAD_SLUG = "The address may use lowercase letters, digits and dashes, and starts with a letter or digit.";
const RESERVED_SLUG = "That address is reserved. Choose another.";

/** The company's address on the new server follows the company address rule (as checkCompanyInput). */
function checkMovedSlug(v: unknown): string {
  if (typeof v !== "string" || !SLUG_RE.test(v)) throw new MoveError(BAD_SLUG, 400);
  if (RESERVED_SEGMENTS.has(v) || COMPANY_ONLY_RESERVED.has(v)) throw new MoveError(RESERVED_SLUG, 400);
  return v;
}

/** Switch a frozen company to its new server: from now on every page of it here (at any address it ever had) leads
 *  to the same page there, at toAddress + /yosched/<toCompanySlug>/<schedule>, and every API call is answered 410.
 *  Only while frozen and not yet switched; refused when the move changed since the page loaded (its updatedAt). */
export async function switchCompany(actor: ActorClaims, input: { companyId: unknown; toCompanySlug: unknown; updatedAt: unknown }): Promise<{ movedAt: Date; updatedAt: Date }> {
  const { companyId, updatedAt } = input;
  if (!idOk(companyId) || typeof updatedAt !== "string" || updatedAt.length > 40) throw new MoveError(CHOOSE, 400);
  const toCompanySlug = checkMovedSlug(input.toCompanySlug);
  try {
    const out = await dirWrite({ actor, requireServerAdmin: true, logins: [], moves: "change" }, async (tx) => {
      const co = await tx.company.findUnique({ where: { id: companyId }, select: { status: true, deletedAt: true } });
      if (!co || co.status !== "active" || co.deletedAt) throw new MoveError(NO_COMPANY, 404);
      const row = await tx.companyMove.findUnique({ where: { companyId }, select: { movedAt: true, updatedAt: true } });
      if (!row) throw new MoveError(NOT_FROZEN, 404);
      if (row.movedAt) throw new MoveError(ALREADY_SWITCHED, 409);
      if (row.updatedAt.toISOString() !== updatedAt) throw new MoveError(STALE, 409);
      return tx.companyMove.update({ where: { companyId }, data: { toCompanySlug, movedAt: new Date() }, select: { movedAt: true, updatedAt: true } });
    });
    return { movedAt: out.movedAt as Date, updatedAt: out.updatedAt };
  } finally {
    forgetScheduleList(); // the cached list carries each schedule's switch
  }
}

/** Undo the switch: the company is frozen again (read-only here, its pages served here again). */
export async function undoSwitch(actor: ActorClaims, input: { companyId: unknown; updatedAt: unknown }): Promise<{ updatedAt: Date }> {
  const { companyId, updatedAt } = input;
  if (!idOk(companyId) || typeof updatedAt !== "string" || updatedAt.length > 40) throw new MoveError(CHOOSE, 400);
  try {
    return await dirWrite({ actor, requireServerAdmin: true, logins: [], moves: "change" }, async (tx) => {
      const row = await tx.companyMove.findUnique({ where: { companyId }, select: { movedAt: true, updatedAt: true } });
      if (!row) throw new MoveError(NOT_FROZEN, 404);
      if (!row.movedAt) throw new MoveError(NOT_SWITCHED, 409);
      if (row.updatedAt.toISOString() !== updatedAt) throw new MoveError(STALE, 409);
      return tx.companyMove.update({ where: { companyId }, data: { toCompanySlug: null, movedAt: null }, select: { updatedAt: true } });
    });
  } finally {
    forgetScheduleList();
  }
}

/** /go: the schedules this login can open here, never one of a switched company; and where each switched company
 *  of theirs went (so a person whose only schedules moved is told where). */
export async function goSchedules(loginId: string): Promise<{ mine: (ScheduleRow & { canBackUp: boolean })[]; movedTo: { toName: string; href: string }[] }> {
  const { schedulesForLogin } = await import("./logins");
  const all = await schedulesForLogin(loginId);
  const movedTo = new Map<string, { toName: string; href: string }>();
  for (const s of all) if (s.moved && !movedTo.has(s.companyId)) movedTo.set(s.companyId, { toName: s.moved.toName, href: movedCompanyHref(s.moved.toAddress, s.moved.toCompanySlug) });
  return { mine: all.filter((s) => !s.moved), movedTo: [...movedTo.values()] };
}

/** The companies switched to another server, by id (the automatic backups skip them). */
export async function switchedCompanyIds(): Promise<Set<string>> {
  if (scheduleListStubbed()) return new Set();
  return new Set((await dirPrisma().companyMove.findMany({ where: { movedAt: { not: null } }, select: { companyId: true } })).map((m) => m.companyId));
}

export type CompanyMoveView = { companyId: string; toName: string; toAddress: string; frozenAt: Date; updatedAt: Date; switched: boolean;
  /** Slice 3c: set together at the switch. */ toCompanySlug: string | null; movedAt: Date | null };

/** Every recorded move whose company is here, by company id (the Admin pages). */
export async function listCompanyMoves(): Promise<Map<string, CompanyMoveView>> {
  if (scheduleListStubbed()) {
    return new Map([...(g.__yoschedMovesForTests ?? new Map()).entries()].map(([companyId, m]) =>
      [companyId, { companyId, ...m, frozenAt: new Date(0), updatedAt: new Date(0), switched: false, toCompanySlug: null, movedAt: null }]));
  }
  const rows = await dirPrisma().$queryRawUnsafe<Omit<CompanyMoveView, "switched">[]>(
    `SELECT m."companyId", m."toName", m."toAddress", m."frozenAt", m."updatedAt", m."movedAt", m."toCompanySlug" FROM yosched_dir."company_moves" m
       JOIN yosched_dir."companies" c ON c."id" = m."companyId" ORDER BY m."companyId"`);
  return new Map(rows.map((r) => [r.companyId, { companyId: r.companyId, toName: r.toName, toAddress: r.toAddress, frozenAt: r.frozenAt, updatedAt: r.updatedAt,
    switched: r.movedAt !== null, toCompanySlug: r.toCompanySlug, movedAt: r.movedAt }]));
}

/** Refuse (423) a restore of a frozen company's data, before any work: read fresh. Under the restore fence (which
 *  excludes a freeze, run inside the directory gate) the answer holds until the restore ends. */
export async function refuseIfCompanyMoving(companyId: string): Promise<void> {
  const m = await moveForCompany(companyId);
  if (m) throw new CompanyMovingError(m);
}
export async function refuseIfScheduleMoving(scheduleId: string): Promise<void> {
  const m = await moveForSchedule(scheduleId);
  if (m) throw new CompanyMovingError(m);
}
