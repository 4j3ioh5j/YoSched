/** A unique violation, however it arrives: from pg (23505), from a Prisma model write (P2002), or
 *  from a Prisma raw statement or a trigger (P2010, the driver's original code 23505). Card #683:
 *  the address triggers raise 23505 for an address used before. */
export function isUniqueViolation(e: unknown): boolean {
  const x = e as { code?: string; meta?: { code?: string; driverAdapterError?: { cause?: { originalCode?: string } } } } | null;
  return x?.code === "23505" || x?.code === "P2002" || x?.meta?.code === "23505" || x?.meta?.driverAdapterError?.cause?.originalCode === "23505";
}
