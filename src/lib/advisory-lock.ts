// Card #612: transaction advisory locks, scoped to the schedule. Postgres advisory locks are
// per DATABASE, and every schedule shares one database, so the same key in two schedules
// would make them wait on each other. The key folds in current_schema(), which each
// schedule's pool pins (src/lib/directory/db-url.ts).
// Every advisory lock in the app goes through here (a test refuses pg_advisory elsewhere).

type RawTagged = { $executeRaw(strings: TemplateStringsArray, ...values: unknown[]): PromiseLike<unknown> };

/** Take a transaction-scoped lock on (namespace, key) in the current schedule. */
export async function advisoryXactLock(tx: RawTagged, namespace: string, key = ""): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(current_schema() || ':' || ${namespace}::text || ':' || ${key}::text, 0))`;
}
