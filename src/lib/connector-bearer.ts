/** Card #1029 S1: does a request carry a Bearer header at all? The middleware's test (no imports, so it
 *  runs wherever the middleware runs); whether the key is valid is decided by the route. */
export function hasBearer(header: string | null | undefined): boolean {
  return typeof header === "string" && /^Bearer \S/.test(header.trim());
}
