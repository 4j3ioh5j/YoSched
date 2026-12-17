/**
 * Card #1030 S3 (review #7436): reading and writing many person-days without one query parameter per
 * cell. A stamped export records every person-day of its range (up to 366 days × the roster), and a
 * `where: { OR: [{ staffId, date }, …] }` over that many cells passes Postgres's bind-parameter limit
 * (Prisma P2029). Reads instead ask for a BOX (the staff in the set × the date span: two small
 * parameter lists) and keep the exact keys in memory; writes go in bounded chunks.
 */

const day = (d: Date) => d.toISOString().slice(0, 10);

/** The key of one person-day. */
export const cellKey = (staffId: string, date: Date) => `${staffId}|${day(date)}`;

/** The box holding every key: its staff and its date span; null for no keys. */
export function keyBox(keys: readonly { staffId: string; date: Date }[]): { staffId: { in: string[] }; date: { gte: Date; lte: Date } } | null {
  if (keys.length === 0) return null;
  let lo = keys[0].date, hi = keys[0].date;
  for (const k of keys) {
    if (k.date < lo) lo = k.date;
    if (k.date > hi) hi = k.date;
  }
  return { staffId: { in: [...new Set(keys.map((k) => k.staffId))].sort() }, date: { gte: lo, lte: hi } };
}

/** Only the rows whose person-day is one of `keys` (a box also holds other days of the same people). */
export function onlyKeys<T extends { staffId: string; date: Date }>(rows: readonly T[], keys: readonly { staffId: string; date: Date }[]): T[] {
  const want = new Set(keys.map((k) => cellKey(k.staffId, k.date)));
  return rows.filter((r) => want.has(cellKey(r.staffId, r.date)));
}

/** Rows per createMany and ids per `in` list: far below the parameter limit for any row width used here. */
export const WRITE_CHUNK = 2_000;

export function chunks<T>(rows: readonly T[], size = WRITE_CHUNK): T[][] {
  if (!Number.isInteger(size) || size < 1) throw new Error("internal: chunk size");
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += size) out.push(rows.slice(i, i + size));
  return out;
}
