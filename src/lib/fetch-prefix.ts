import { BASE_PATH } from "./base-path";
import { classifyAddress } from "./address";

// Card #612 S3a: where an app-absolute fetch goes. Pure; base-path-fetch.ts applies it.
//   - already under BASE_PATH (Auth.js's client): as is;
//   - a schedule API (/api/…, not a directory one): under the schedule this page was LOADED
//     for (/yosched/<company>/<schedule>/api/…). From a page with no schedule, or once the
//     page's address names another schedule than it was loaded for, it throws: a request
//     must never reach a schedule the page's data doesn't belong to;
//   - a directory API, a directory page or an asset: under BASE_PATH only.

/** "/<company>/<schedule>" for a browser pathname (with BASE_PATH), or null. */
export function schedulePrefixOf(pathname: string): string | null {
  const rest = pathname === BASE_PATH ? "/" : pathname.startsWith(BASE_PATH + "/") ? pathname.slice(BASE_PATH.length) : pathname;
  const a = classifyAddress(rest);
  return a.kind === "schedule" ? `/${a.company}/${a.schedule}` : null;
}

export class ScheduleFetchError extends Error {
  constructor(m: string) { super(m); this.name = "ScheduleFetchError"; }
}

export function prefixFetchPath(path: string, bootPrefix: string | null, currentPrefix: string | null): string {
  if (!path.startsWith("/") || path.startsWith("//")) return path;
  if (path === BASE_PATH || path.startsWith(BASE_PATH + "/") || path.startsWith(BASE_PATH + "?")) return path;
  const pathname = path.split(/[?#]/, 1)[0];
  if (classifyAddress(pathname).kind !== "unprefixed-api") return BASE_PATH + path;
  if (!bootPrefix) throw new ScheduleFetchError(`A schedule request (${pathname}) from a page that has no schedule`);
  if (currentPrefix !== bootPrefix) throw new ScheduleFetchError("This page now shows another schedule's address. Reload the page.");
  return BASE_PATH + bootPrefix + path;
}
