import { AsyncLocalStorage } from "node:async_hooks";
import { CompanyMovedError, NoScheduleError, ScheduleUnavailableError, currentScheduleRef, resolveSchedule, runInSchedule, type ScheduleRef } from "@/lib/schedule-context";
import { freshReadySchedules, scheduleStateNow } from "@/lib/directory/schedules";
import { ScheduleDeletedError, ScheduleErasedError, CompanyDeletedError } from "@/lib/directory/deleted-errors";
import { SessionEndedError, NotServerAdminError } from "@/lib/directory/dir-write";
import { CompanyMovingError, type MoveTarget } from "@/lib/directory/moving-errors";
import { moveForSchedule } from "@/lib/directory/company-moves";

// Card #314: the write fence. YoSched runs as ONE Node process, so a readers–writer gate in
// memory is enough to keep a backup or restore from seeing — or being followed by — half of
// an application save. Every route handler holds the gate SHARED for its whole run (all its
// transactions and post-commit work); backup and restore hold it EXCLUSIVE, after every
// in-flight handler has finished. The Prisma client refuses any write made outside a holder
// (src/lib/prisma.ts), so a writer that skips the gate fails loudly instead of slipping past.

export class GateBusyError extends Error {
  constructor() { super("YoSched is busy with a backup or restore — try again in a minute"); this.name = "GateBusyError"; }
}
export class GateDrainTimeoutError extends Error {
  constructor() { super("Another long operation (for example an auto-schedule run) is still going — try again in a minute. Nothing was read or changed."); this.name = "GateDrainTimeoutError"; }
}
export class GateMissingError extends Error {
  constructor(what: string) { super(`Write outside the write gate: ${what}`); this.name = "GateMissingError"; }
}

type Mode = "shared" | "exclusive";
/** One holding of a gate (card #613 3a): what the schedule-data guard learned while it is held. The company's
 *  move can't change while a schedule's gate is held (a freeze drains it), so it is read once, at the first write. */
type Acquisition = { mode: Mode; move?: Promise<MoveTarget | null>; refused?: CompanyMovingError };
export type GateOptions = { sharedWaitMs?: number; drainMs?: number; name?: string };

// Tests only (card #612 S3a, T6): every real acquisition, "<gate>:<mode>", in order.
const LOG_KEY = Symbol.for("yosched.gateLog");
export function setGateLogForTests(log: string[] | null): void {
  (globalThis as unknown as Record<symbol, string[] | null>)[LOG_KEY] = log;
}
function logAcquire(name: string | undefined, mode: Mode): void {
  const log = (globalThis as unknown as Record<symbol, string[] | null | undefined>)[LOG_KEY];
  if (log && name) log.push(`${name}:${mode}`);
}

export function createWriteGate(opts: GateOptions = {}) {
  const sharedWaitMs = opts.sharedWaitMs ?? 120_000;
  const drainMs = opts.drainMs ?? 60_000;
  const als = new AsyncLocalStorage<Acquisition>();
  let active = 0; // shared holders running
  let exclusiveHeld = false;
  let pending = 0; // exclusives waiting (writer preference: new shared holders queue behind them)
  let exclusiveQueue: Promise<void> = Promise.resolve(); // serializes exclusives
  let waiters: Array<() => void> = [];

  const notify = () => { const w = waiters; waiters = []; for (const f of w) f(); };
  /** Wait until `ready()` holds, re-checking on every state change; false on timeout. */
  function waitUntil(ready: () => boolean, ms: number): Promise<boolean> {
    if (ready()) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => { if (!done) { done = true; resolve(false); } }, ms);
      const check = () => {
        if (done) return;
        if (ready()) { done = true; clearTimeout(timer); resolve(true); } else waiters.push(check);
      };
      waiters.push(check);
    });
  }

  async function shared<T>(fn: () => Promise<T>): Promise<T> {
    if (als.getStore()) return fn();
    const ok = await waitUntil(() => !exclusiveHeld && pending === 0, sharedWaitMs);
    if (!ok) throw new GateBusyError();
    active++;
    logAcquire(opts.name, "shared");
    try {
      return await als.run({ mode: "shared" }, fn);
    } finally {
      active--;
      notify();
    }
  }

  async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const held = als.getStore()?.mode;
    if (held === "exclusive") return fn();
    if (held === "shared") throw new GateMissingError("an exclusive operation requested inside a request that holds the gate");
    pending++;
    let release!: () => void;
    const prev = exclusiveQueue;
    exclusiveQueue = new Promise<void>((r) => { release = r; });
    try {
      await prev;
      const drained = await waitUntil(() => active === 0, drainMs);
      if (!drained) throw new GateDrainTimeoutError();
      exclusiveHeld = true;
    } catch (e) {
      pending--;
      release();
      notify();
      throw e;
    }
    pending--;
    logAcquire(opts.name, "exclusive");
    try {
      return await als.run({ mode: "exclusive" }, fn);
    } finally {
      exclusiveHeld = false;
      release();
      notify();
    }
  }

  function requireToken(what: string): void {
    if (!als.getStore()) throw new GateMissingError(what);
  }

  /** Wrap a route handler: it holds the gate shared for its whole run. */
  function gated<A extends unknown[]>(handler: (...args: A) => Promise<Response>): (...args: A) => Promise<Response> {
    return async (...args: A) => {
      try {
        return await shared(() => handler(...args));
      } catch (e) {
        if (e instanceof GateBusyError || e instanceof GateDrainTimeoutError) {
          return new Response(JSON.stringify({ error: e.message, busy: true }), { status: 503, headers: { "content-type": "application/json", "retry-after": "60" } });
        }
        throw e;
      }
    };
  }

  return { shared, exclusive, requireToken, gated, holding: () => als.getStore()?.mode ?? null, acquisition: () => als.getStore() ?? null };
}

// Card #612: one gate per SCHEDULE. A backup or restore of one schedule drains and blocks only
// that schedule's requests. Next.js loads separate module copies for routes, pages and
// instrumentation, so the gates live on globalThis (card 266 lesson). A schedule's Prisma client
// checks ITS gate (src/lib/prisma.ts), so holding schedule A's gate never licenses a write to B.
type Gate = ReturnType<typeof createWriteGate>;
const g = globalThis as unknown as { __yoschedWriteGates?: Map<string, Gate> };
const gates = g.__yoschedWriteGates ?? (g.__yoschedWriteGates = new Map<string, Gate>());

export function gateFor(scheduleId: string): Gate {
  let gate = gates.get(scheduleId);
  if (!gate) { gate = createWriteGate({ name: scheduleId }); gates.set(scheduleId, gate); }
  return gate;
}

// Card #612 S3a (r4 layer 1): the DIRECTORY gate. Logins, the server settings, the auth epoch
// and the server-admins check span every schedule, so a restore of ANY kind fences the whole
// server: it holds this gate EXCLUSIVE, then every ready schedule's gate (withRestoreFence).
// Every schedule request and every directory request holds it SHARED, a schedule request
// before its own schedule's gate. The order is always "@directory" → schedule gates by id
// ascending, so no holder of a schedule gate ever waits on "@directory". (Not a schedule id:
// ids are cuids, which never start with "@".)
export const DIRECTORY_GATE = "@directory";
const directoryGate = (): Gate => gateFor(DIRECTORY_GATE);

/** Every restore (a schedule's, both first-run phases, the logins restore) runs inside this:
 *  in-flight requests of every schedule and of the directory finish first, and none starts
 *  until the restore is done. One restore at a time, server-wide. */
export async function withRestoreFence<T>(fn: () => Promise<T>): Promise<T> {
  return directoryGate().exclusive(async () => {
    // Read under the directory gate: the list a restore fences is the list when it starts.
    const ids = (await freshReadySchedules()).map((s) => s.id).sort();
    const holdAll = (i: number): Promise<T> => (i === ids.length ? fn() : gateFor(ids[i]).exclusive(() => holdAll(i + 1)));
    return holdAll(0);
  });
}

/** Card #719: once the gate is held, the schedule is read again FRESH: a delete (or, slice 2b, an erase)
 *  holds the schedule's gate exclusive, so a request that waited for it while its schedule was deleted or
 *  erased stops here (410, with the sentence that says which). */
async function notDeleted<T>(ref: ScheduleRef, fn: () => Promise<T>): Promise<T> {
  const { gone, moved } = await scheduleStateNow(ref.id);
  if (gone === "erased") throw new ScheduleErasedError();
  if (gone) throw new ScheduleDeletedError();
  // Card #613 3c: the company was switched to another server: nothing runs here any more (410), before any work.
  if (moved) throw new CompanyMovedError(moved);
  const out = await runInSchedule(ref, fn);
  // Card #613 3a: a write refused because the company is moving, which the work caught and answered some other
  // way (a route's own catch-all), still answers 423: the person sees why, never a generic failure.
  const refused = gateFor(ref.id).acquisition()?.refused;
  if (refused) throw refused;
  return out;
}

// Card #613 slice 3a: while a schedule's company is frozen for its move, every write to the schedule's data is
// refused (CompanyMovingError, 423), except inside a NAMED exemption. The method of a request decides nothing.
// A test pins every whileMoving call site (src/lib/__tests__/company-moves-sites-613s3a.test.ts).
export type MoveExemption =
  /** The backup services' own status and marks: backups keep running while frozen. */
  | "backup marks"
  /** First-run and whole-server recovery (service.ts initial restore, server-restore.ts restoreSavedSchedules):
   *  a recovery rebuilds what the file holds; it never trips over the move it carries. */
  | "recovery"
  /** A row derived only from data already saved (a settings row of the schema's defaults, the pay periods built
   *  from the saved anchor), written on a page read. Never a person's edit. */
  | "derived default"
  /** The editors' presence heartbeat (user_activity): not the schedule's data, never backed up. */
  | "presence";

const gm = globalThis as unknown as { __yoschedMoveExempt?: AsyncLocalStorage<MoveExemption> };
const exemptAls = gm.__yoschedMoveExempt ?? (gm.__yoschedMoveExempt = new AsyncLocalStorage<MoveExemption>());

/** Run fn with schedule-data writes allowed while the company is moving, for this named reason only. */
export function whileMoving<T>(reason: MoveExemption, fn: () => Promise<T>): Promise<T> {
  return exemptAls.run(reason, fn);
}

/** Called by the schedule's Prisma client before each write, with the gate already required (prisma.ts). */
export async function assertScheduleWritable(scheduleId: string): Promise<void> {
  if (exemptAls.getStore()) return;
  const acq = gateFor(scheduleId).acquisition();
  if (!acq) return; // requireToken already refused it
  // Read once per holding, while it is held: a freeze drains this gate before it commits.
  acq.move ??= moveForSchedule(scheduleId);
  const move = await acq.move;
  if (!move) return;
  const e = new CompanyMovingError(move);
  acq.refused ??= e;
  throw e;
}

/** The gate of the current work's schedule (src/lib/schedule-context.ts). The work then runs
 *  inside that schedule, so everything it does resolves to the same one. */
export const writeGate = {
  async shared<T>(fn: () => Promise<T>): Promise<T> {
    const ref = await resolveSchedule();
    return directoryGate().shared(() => gateFor(ref.id).shared(() => notDeleted(ref, fn)));
  },
  /** One schedule's backup or snapshot: its own gate exclusive (the directory gate shared). */
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const ref = await resolveSchedule();
    return directoryGate().shared(() => gateFor(ref.id).exclusive(() => notDeleted(ref, fn)));
  },
  /** The mode the current work holds on its schedule's gate, or null. */
  holding(): Mode | null {
    const ref = currentScheduleRef();
    return ref ? gateFor(ref.id).holding() : null;
  },
};

function busyResponse(e: unknown): Response | null {
  if (e instanceof GateBusyError || e instanceof GateDrainTimeoutError) {
    return new Response(JSON.stringify({ error: e.message, busy: true }), { status: 503, headers: { "content-type": "application/json", "retry-after": "60" } });
  }
  // Card #612 S3a: a login write rechecks the session under its row lock (dirWrite).
  if (e instanceof SessionEndedError) {
    return new Response(JSON.stringify({ error: e.message }), { status: 401, headers: { "content-type": "application/json" } });
  }
  if (e instanceof NotServerAdminError) {
    return new Response(JSON.stringify({ error: e.message }), { status: 403, headers: { "content-type": "application/json" } });
  }
  // Card #613 3a: the company is frozen for its move.
  if (e instanceof CompanyMovingError) {
    return new Response(JSON.stringify({ error: e.message, moving: true }), { status: 423, headers: { "content-type": "application/json" } });
  }
  // Card #613 3c: the company was switched to another server (before NoScheduleError, which it also is).
  if (e instanceof CompanyMovedError) {
    return new Response(JSON.stringify({ error: e.message, moved: true }), { status: 410, headers: { "content-type": "application/json" } });
  }
  // Card #719: a deleted schedule or company.
  if (e instanceof ScheduleDeletedError || e instanceof CompanyDeletedError) {
    return new Response(JSON.stringify({ error: e.message }), { status: 410, headers: { "content-type": "application/json" } });
  }
  if (e instanceof NoScheduleError) {
    return new Response(JSON.stringify({ error: e.message }), { status: 404, headers: { "content-type": "application/json" } });
  }
  if (e instanceof ScheduleUnavailableError) {
    return new Response(JSON.stringify({ error: e.message }), { status: 503, headers: { "content-type": "application/json" } });
  }
  return null;
}

/** Wrap a route handler: it resolves its schedule once and holds that schedule's gate shared
 *  for its whole run. */
export function gated<A extends unknown[]>(handler: (...args: A) => Promise<Response>): (...args: A) => Promise<Response> {
  return async (...args: A) => {
    try {
      return await writeGate.shared(() => handler(...args));
    } catch (e) {
      const busy = busyResponse(e);
      if (busy) return busy;
      throw e;
    }
  };
}

/** Card #612 S3a: a DIRECTORY route (sign-in, account, the logins backup, /api/dir): no
 *  schedule; it holds the directory gate shared for its whole run. */
export function dirRoute<A extends unknown[]>(handler: (...args: A) => Promise<Response>): (...args: A) => Promise<Response> {
  return async (...args: A) => {
    try {
      return await directoryGate().shared(() => handler(...args));
    } catch (e) {
      const busy = busyResponse(e);
      if (busy) return busy;
      throw e;
    }
  };
}

/** NextAuth's { GET, POST } pair as directory routes (S3a: sign-in names no schedule). */
export function dirHandlers<H extends { GET: (req: never) => Promise<Response>; POST: (req: never) => Promise<Response> }>(h: H): H {
  return { ...h, GET: dirRoute(h.GET as (...a: unknown[]) => Promise<Response>), POST: dirRoute(h.POST as (...a: unknown[]) => Promise<Response>) } as H;
}

/** Backup and restore routes: the handler does NOT hold the gate shared (it takes it
 *  exclusively inside, via src/lib/backup/service.ts); a busy gate becomes a 503. */
export function exclusiveRoute<A extends unknown[]>(handler: (...args: A) => Promise<Response>): (...args: A) => Promise<Response> {
  return async (...args: A) => {
    try {
      return await handler(...args);
    } catch (e) {
      const busy = busyResponse(e);
      if (busy) return busy;
      throw e;
    }
  };
}

/** NextAuth's { GET, POST } pair, each holding the gate. */
export function gatedHandlers<H extends { GET: (req: never) => Promise<Response>; POST: (req: never) => Promise<Response> }>(h: H): H {
  return { ...h, GET: gated(h.GET as (...a: unknown[]) => Promise<Response>), POST: gated(h.POST as (...a: unknown[]) => Promise<Response>) } as H;
}
