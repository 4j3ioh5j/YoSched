import { AsyncLocalStorage } from "node:async_hooks";
import { NoScheduleError, ScheduleUnavailableError, currentScheduleRef, resolveSchedule, runInSchedule } from "@/lib/schedule-context";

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
export type GateOptions = { sharedWaitMs?: number; drainMs?: number };

export function createWriteGate(opts: GateOptions = {}) {
  const sharedWaitMs = opts.sharedWaitMs ?? 120_000;
  const drainMs = opts.drainMs ?? 60_000;
  const als = new AsyncLocalStorage<Mode>();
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
    try {
      return await als.run("shared", fn);
    } finally {
      active--;
      notify();
    }
  }

  async function exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const held = als.getStore();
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
    try {
      return await als.run("exclusive", fn);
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

  return { shared, exclusive, requireToken, gated, holding: () => als.getStore() ?? null };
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
  if (!gate) { gate = createWriteGate(); gates.set(scheduleId, gate); }
  return gate;
}

/** The gate of the current work's schedule (src/lib/schedule-context.ts). The work then runs
 *  inside that schedule, so everything it does resolves to the same one. */
export const writeGate = {
  async shared<T>(fn: () => Promise<T>): Promise<T> {
    const ref = await resolveSchedule();
    return gateFor(ref.id).shared(() => runInSchedule(ref, fn));
  },
  async exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const ref = await resolveSchedule();
    return gateFor(ref.id).exclusive(() => runInSchedule(ref, fn));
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
  if (e instanceof NoScheduleError || e instanceof ScheduleUnavailableError) {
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
