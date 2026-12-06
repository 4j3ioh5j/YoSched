/** A unique violation, however it arrives: from pg (23505), from a Prisma model write (P2002), or
 *  from a Prisma raw statement or a trigger (P2010, the driver's original code 23505). Card #683:
 *  the address triggers raise 23505 for an address used before. */
export function isUniqueViolation(e: unknown): boolean {
  const x = e as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } } | null;
  return x?.code === "23505" || x?.code === "P2002" || x?.meta?.code === "23505" || x?.meta?.driverAdapterError?.cause?.originalCode === "23505";
}

/** Card #719 slice 2b: a statement met a table or schema that is gone (42P01 undefined_table, 3F000
 *  invalid_schema_name), however it arrives (pg, or Prisma's raw P2010 wrapper with the driver's code).
 *  An erase drops a deleted schedule's schema; a reader that listed it a moment before meets this. */
export function isDroppedRelation(e: unknown): boolean {
  const seen = new Set<unknown>();
  const hit = (c: unknown) => c === "42P01" || c === "3F000";
  const walk = (v: unknown, depth: number): boolean => {
    if (!v || typeof v !== "object" || seen.has(v) || depth > 6) return false;
    seen.add(v);
    const o = v as Record<string, unknown>;
    if (hit(o.code) || hit(o.originalCode)) return true;
    return Object.keys(o).some((k) => walk(o[k], depth + 1)) || walk(o.cause, depth + 1);
  };
  return walk(e, 0);
}

/** Card #719 slice 2b: run a whole read again, once, when it met a schema an erase dropped after the read
 *  listed it (the second run lists the schedule as erased and skips it). A second failure is thrown. */
export async function retryOnceIfDropped<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (!isDroppedRelation(e)) throw e;
    return fn();
  }
}
