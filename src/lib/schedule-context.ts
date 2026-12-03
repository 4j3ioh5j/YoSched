import { AsyncLocalStorage } from "node:async_hooks";
import { readySchedules, getSchedule, type ScheduleRow } from "@/lib/directory/schedules";

// Card #612: which schedule a piece of work belongs to. Every database call resolves it:
//   1. the schedule this async context runs in (runInSchedule: a gated request, a backup job);
//   2. while the server has exactly one ready schedule, that one (S1's transitional rule;
//      S3 replaces it with the schedule named by the request's own address);
//   3. otherwise NoScheduleError: never a guess.
// A request resolves once, when it takes the write gate (src/lib/write-gate.ts), and then runs
// inside runInSchedule, so all its statements and transactions use the same schedule.

export type ScheduleRef = Pick<ScheduleRow, "id" | "schemaName">;

export class NoScheduleError extends Error {
  constructor(why = "No schedule was chosen for this request") { super(why); this.name = "NoScheduleError"; }
}

/** The schedule exists but can't be served now (not ready, or its database is behind this build). */
export class ScheduleUnavailableError extends Error {
  constructor(why: string) { super(why); this.name = "ScheduleUnavailableError"; }
}

// One store per process: Next.js loads separate module copies (card 266 lesson).
const KEY = Symbol.for("yosched.scheduleContext");
function als(): AsyncLocalStorage<ScheduleRef> {
  const g = globalThis as unknown as Record<symbol, AsyncLocalStorage<ScheduleRef> | undefined>;
  return (g[KEY] ??= new AsyncLocalStorage<ScheduleRef>());
}

/** Run fn with every database call inside it bound to this schedule. Nesting another schedule
 *  inside is refused: one piece of work never spans two schedules by accident. */
export function runInSchedule<T>(ref: ScheduleRef, fn: () => T): T {
  const held = als().getStore();
  if (held && held.id !== ref.id) throw new Error(`Already working in schedule ${held.id}; refused to switch to ${ref.id}`);
  return als().run({ id: ref.id, schemaName: ref.schemaName }, fn);
}

/** Run fn in the schedule with this id (it must exist and be ready). */
export async function runInScheduleId<T>(id: string, fn: () => Promise<T>): Promise<T> {
  const row = await getSchedule(id);
  if (!row) throw new NoScheduleError(`No schedule ${id}`);
  if (row.status !== "ready") throw new ScheduleUnavailableError(`Schedule ${row.slug} is ${row.status}`);
  return runInSchedule(row, fn);
}

export function currentScheduleRef(): ScheduleRef | null {
  return als().getStore() ?? null;
}

/** The schedule of the current work (see the order at the top of this file). */
export async function resolveSchedule(): Promise<ScheduleRef> {
  const held = als().getStore();
  if (held) return held;
  const ready = await readySchedules();
  if (ready.length === 1) return { id: ready[0].id, schemaName: ready[0].schemaName };
  throw new NoScheduleError(ready.length === 0 ? "This server has no ready schedule" : "Several schedules exist and none was chosen for this request");
}

/** Resolve the schedule once and run fn inside it, so every later step (even one after a gate is
 *  released) stays in the same schedule. */
export async function inResolvedSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const ref = await resolveSchedule();
  return runInSchedule(ref, fn);
}
