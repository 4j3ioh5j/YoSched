import pg from "pg";
import { PrismaPg } from "@prisma/adapter-pg";
import { Prisma, PrismaClient } from "../generated/prisma/client";
import { isWriteOperation } from "./prisma-write-guard";
import { gateFor, assertScheduleWritable } from "./write-gate";
import { poolConfigFor, assertSchemaName } from "./directory/db-url";
import { resolveSchedule, ScheduleUnavailableError, type ScheduleRef } from "./schedule-context";
import { REQUIRED_MIGRATION } from "./schema-version";

// Card #612: one Prisma client per schedule, each on its own pool whose search_path is exactly
// that schedule's schema. `prisma` keeps the shape every caller already uses, but each call
// resolves its schedule first (src/lib/schedule-context.ts) and runs on that schedule's client.
// Inside $transaction the callback gets the schedule's own transaction client, so a whole
// transaction always stays in one schedule.

type Entry = {
  ref: ScheduleRef;
  base: PrismaClient;
  client: PrismaClient;
  pool: pg.Pool;
  inflight: number;
  lastUsed: number;
  /** The schema holds this build's newest migration (checked once; a miss is rechecked later). */
  migrated: Promise<void> | null;
  migratedFailAt: number;
};

/** At most this many schedules keep a pool open; an idle one is closed to make room. */
export const MAX_OPEN_SCHEDULES = 8;
const MIGRATION_RECHECK_MS = 30_000;

const g = globalThis as unknown as { __yoschedScheduleClients?: Map<string, Entry> };
const entries = g.__yoschedScheduleClients ?? (g.__yoschedScheduleClients = new Map<string, Entry>());

function createEntry(ref: ScheduleRef): Entry {
  const schema = assertSchemaName(ref.schemaName);
  const pool = new pg.Pool(poolConfigFor(schema));
  // An idle connection the server drops (a restart, a network blip) is reported on the pool; without
  // a listener Node treats it as an uncaught error and the whole process stops.
  pool.on("error", (e) => console.error(`[db] idle connection to schedule ${ref.id} lost: ${e.message}`));
  const base = new PrismaClient({ adapter: new PrismaPg(pool, { schema }) });
  const gate = gateFor(ref.id);
  // Card #314: fail closed. A write made outside THIS schedule's write gate throws, so no writer
  // can straddle a backup or follow a restore unseen, nor reach this schedule while holding
  // another schedule's gate. The cast keeps the PrismaClient type every caller already uses.
  const client = base.$extends({
    query: {
      async $allOperations({ model, operation, args, query }) {
        if (isWriteOperation(operation, args)) {
          gate.requireToken(`${model ?? "raw"}.${operation}`);
          // Card #613 3a: refused (423) while the schedule's company is frozen for its move.
          await assertScheduleWritable(ref.id);
        }
        return query(args);
      },
    },
  }) as unknown as PrismaClient;
  return { ref: { id: ref.id, schemaName: schema }, base, client, pool, inflight: 0, lastUsed: Date.now(), migrated: null, migratedFailAt: 0 };
}

function closeEntry(e: Entry): void {
  void e.base.$disconnect().catch(() => {}).then(() => e.pool.end()).catch(() => {});
}

/** Close idle pools beyond the cap, least recently used first. A busy one is never closed. */
function evictIdle(): void {
  if (entries.size <= MAX_OPEN_SCHEDULES) return;
  const idle = [...entries.values()].filter((e) => e.inflight === 0).sort((a, b) => a.lastUsed - b.lastUsed);
  for (const e of idle) {
    if (entries.size <= MAX_OPEN_SCHEDULES) break;
    entries.delete(e.ref.id);
    closeEntry(e);
  }
}

function entryFor(ref: ScheduleRef): Entry {
  let e = entries.get(ref.id);
  if (e && e.ref.schemaName !== ref.schemaName) { entries.delete(ref.id); closeEntry(e); e = undefined; }
  if (!e) { e = createEntry(ref); entries.set(ref.id, e); }
  return e;
}

/** A build serves a schema that holds at least its own newest migration (a newer schema is fine:
 *  migrations only add). A schedule behind this build is refused, not half-served. */
function checkMigrated(e: Entry): Promise<void> {
  if (e.migrated && !(e.migratedFailAt && Date.now() - e.migratedFailAt > MIGRATION_RECHECK_MS)) return e.migrated;
  e.migratedFailAt = 0;
  const p = (async () => {
    const rows = await e.base.$queryRawUnsafe<{ ok: number }[]>(
      `SELECT 1 AS ok FROM "_prisma_migrations" WHERE "migration_name" = $1 AND "finished_at" IS NOT NULL AND "rolled_back_at" IS NULL LIMIT 1`,
      REQUIRED_MIGRATION,
    );
    if (rows.length === 0) throw new ScheduleUnavailableError("This schedule's database is being updated. Try again in a minute.");
  })();
  e.migrated = p;
  p.catch(() => { e.migratedFailAt = Date.now(); });
  return p;
}

async function withClient<T>(fn: (c: PrismaClient) => Promise<T>): Promise<T> {
  const ref = await resolveSchedule();
  const e = entryFor(ref);
  // Reserved BEFORE any eviction (review #3911): a pool in use, the new one included, is never closed.
  e.inflight++;
  e.lastUsed = Date.now();
  evictIdle();
  try {
    await checkMigrated(e);
    return await fn(e.client);
  } finally {
    e.inflight--;
    e.lastUsed = Date.now();
  }
}

type AnyFn = (...a: unknown[]) => Promise<unknown>;
const RAW = new Set(["$queryRaw", "$executeRaw", "$queryRawUnsafe", "$executeRawUnsafe"]);
const delegates = new Map<string, unknown>();

function delegate(model: string): unknown {
  let d = delegates.get(model);
  if (!d) {
    d = new Proxy({}, {
      get(_t, op) {
        if (typeof op !== "string" || op === "then") return undefined;
        return (...args: unknown[]) =>
          withClient((c) => ((c as unknown as Record<string, Record<string, AnyFn>>)[model][op])(...args) as Promise<unknown>);
      },
    });
    delegates.set(model, d);
  }
  return d;
}

/** Tests and shutdown: close every schedule's pool. */
export async function disconnectAll(): Promise<void> {
  const all = [...entries.values()];
  entries.clear();
  await Promise.all(all.map(async (e) => { await e.base.$disconnect().catch(() => {}); await e.pool.end().catch(() => {}); }));
}

/** Card #1331: the array form of $transaction throws at run time, so it must not compile either. Four saves broke unseen. */
type CallbackTransaction = <R>(fn: (tx: Prisma.TransactionClient) => Promise<R>,
  options?: { maxWait?: number; timeout?: number; isolationLevel?: Prisma.TransactionIsolationLevel }) => Promise<R>;
export type SchedulePrisma = Omit<PrismaClient, "$transaction"> & { $transaction: CallbackTransaction };

export const prisma = new Proxy({} as PrismaClient, {
  get(_t, prop) {
    if (typeof prop !== "string" || prop === "then") return undefined;
    if (prop === "$transaction") {
      return (arg: unknown, opts?: unknown) => {
        if (typeof arg !== "function") throw new Error("Only the callback form of $transaction is supported (card 612)");
        return withClient((c) => (c.$transaction as unknown as AnyFn)(arg, opts));
      };
    }
    if (RAW.has(prop)) return (...args: unknown[]) => withClient((c) => (c as unknown as Record<string, AnyFn>)[prop](...args));
    if (prop === "$disconnect") return disconnectAll;
    if (prop === "$connect") return async () => {};
    if (prop.startsWith("$") || prop.startsWith("_")) throw new Error(`prisma.${prop} is not available on the schedule-scoped client (card 612)`);
    return delegate(prop);
  },
}) as SchedulePrisma;
