import { AsyncLocalStorage } from "node:async_hooks";
import { getSchedule, findScheduleBySlugs, scheduleListStubbed, type ScheduleRow } from "@/lib/directory/schedules";
import { SCHEDULE_HEADER } from "@/lib/address";
import { ScheduleDeletedError, ScheduleErasedError } from "@/lib/directory/deleted-errors";
export { ScheduleDeletedError, ScheduleErasedError } from "@/lib/directory/deleted-errors";

// Card #612: which schedule a piece of work belongs to. Every database call resolves it:
//   1. the schedule this async context runs in (runInSchedule: a gated request, a backup job);
//   2. the schedule the request's address names: the middleware turns /<company>/<schedule>/…
//      into the x-yosched-schedule header (it deletes any header a client sent);
//   3. otherwise NoScheduleError: never a guess (S3a removed S1's "the only ready schedule").
// Card #719: a deleted schedule (or one of a deleted company), at its live address or a retired one,
// is ScheduleDeletedError (410; a page shows the deleted notice). Card #719 slice 2b: one erased for good
// is ScheduleErasedError (a ScheduleDeletedError too: 410; a page shows the erased notice).
// A request resolves once, when it takes the write gate (src/lib/write-gate.ts), and then runs
// inside runInSchedule, so all its statements and transactions use the same schedule.

export type ScheduleRef = Pick<ScheduleRow, "id" | "schemaName">;

export class NoScheduleError extends Error {
  constructor(why = "No schedule was chosen for this request") { super(why); this.name = "NoScheduleError"; }
}

/** Card #613 slice 3c: where a switched company went (company_moves, set together at the switch). */
export type MovedTarget = { toName: string; toAddress: string; toCompanySlug: string };

export function movedSentence(m: Pick<MovedTarget, "toName" | "toAddress">): string {
  return `This company moved to ${m.toName} (${m.toAddress}). Reload the page.`;
}

/** Card #613 slice 3c: the schedule's company was switched to another server. A PAGE forwards there (getPageSession:
 *  it is a NoScheduleError, so a page's not-found path asks where it went first); an API call answers 410 with
 *  movedSentence, never forwarded. */
export class CompanyMovedError extends NoScheduleError {
  readonly status = 410;
  constructor(readonly move: MovedTarget) { super(movedSentence(move)); this.name = "CompanyMovedError"; }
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
  if (row.erased) throw new ScheduleErasedError();
  if (row.deleted) throw new ScheduleDeletedError();
  if (row.status !== "ready") throw new ScheduleUnavailableError(`Schedule ${row.slug} is ${row.status}`);
  return runInSchedule(row, fn);
}

export function currentScheduleRef(): ScheduleRef | null {
  return als().getStore() ?? null;
}


/** The header of the current request, or null outside a request (a job, a script). Any other
 *  error from headers() (for example Next's static-rendering bailout) is not ours to swallow. */
async function requestScheduleHeader(): Promise<string | null> {
  try {
    const { headers } = await import("next/headers");
    return (await headers()).get(SCHEDULE_HEADER);
  } catch (e) {
    if (e instanceof Error && /outside a request scope/.test(e.message)) return null;
    throw e;
  }
}

// Unit tests call route handlers directly, with no address. They get this default; it is set
// only by src/test-setup.ts and honored only under the test runner.
const TEST_DEFAULT = Symbol.for("yosched.testDefaultSchedule");
export function setDefaultScheduleForTests(ref: ScheduleRef | null): void {
  (globalThis as unknown as Record<symbol, ScheduleRef | null>)[TEST_DEFAULT] = ref;
}
function testDefault(): ScheduleRef | null {
  if (!process.env.VITEST) return null;
  return (globalThis as unknown as Record<symbol, ScheduleRef | null | undefined>)[TEST_DEFAULT] ?? null;
}

/** The schedule of the current work (see the order at the top of this file). */
export async function resolveSchedule(): Promise<ScheduleRef> {
  const held = als().getStore();
  if (held) return held;
  const value = await requestScheduleHeader();
  if (value != null) {
    const parts = value.split("/");
    if (parts.length !== 2 || !parts[0] || !parts[1]) throw new NoScheduleError("This schedule was not found");
    const row = await findScheduleBySlugs(parts[0], parts[1]);
    if (!row) {
      // Card #719: a retired address of a deleted schedule (or company) says so, rather than "not found".
      if (!scheduleListStubbed()) {
        const { deletedAddress } = await import("@/lib/directory/addresses");
        const gone = await deletedAddress(parts[0], parts[1]);
        if (gone === "erased") throw new ScheduleErasedError();
        if (gone) throw new ScheduleDeletedError();
      }
      throw new NoScheduleError("This schedule was not found at this address. Reload the page to continue.");
    }
    if (row.erased) throw new ScheduleErasedError();
    if (row.deleted) throw new ScheduleDeletedError();
    if (row.status !== "ready") throw new ScheduleUnavailableError("This schedule isn't available right now. Try again in a minute.");
    // Card #613 3c: its company was switched to another server (the list is forgotten at each switch and its undo;
    // the gate rereads it fresh once held).
    if (row.moved) throw new CompanyMovedError(row.moved);
    return { id: row.id, schemaName: row.schemaName };
  }
  const fallback = testDefault();
  if (fallback) return fallback;
  throw new NoScheduleError("No schedule was named for this request");
}

/** Resolve the schedule once and run fn inside it, so every later step (even one after a gate is
 *  released) stays in the same schedule. */
export async function inResolvedSchedule<T>(fn: () => Promise<T>): Promise<T> {
  const ref = await resolveSchedule();
  return runInSchedule(ref, fn);
}
