// Card #612 S3a: what an address names. Pure (the middleware imports it; no Node APIs).
//
//   /<company>/<schedule>/<rest>  a schedule: the middleware rewrites to /<rest> and sets the
//                                 x-yosched-schedule header the resolver reads;
//   a directory address           sign-in, account, the schedule picker, first-run setup, and
//                                 their APIs: they run with NO schedule;
//   anything else                 an old unprefixed schedule address: a page goes through /go
//                                 (to the last or only schedule), an API is not found.
//
// All paths here are basePath-relative (what remains after /yosched).

/** The request header the middleware sets from the address: "<company slug>/<schedule slug>". */
export const SCHEDULE_HEADER = "x-yosched-schedule";

/** The cookie that remembers the last schedule visited ("<company>/<schedule>"), for /go. */
export const LAST_SCHEDULE_COOKIE = "yosched_last";
/** Card #683: the rest of a schedule PAGE's address (path after the schedule, plus the query), set
 *  by the middleware for GET and HEAD only, so a page under an old address can forward there. A
 *  client's own value is always removed. */
export const REST_HEADER = "x-yosched-rest";

/** A company or schedule slug. */
export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,62})$/;

/** First segments that can never be a company slug: every top-level name of the app (a test
 *  compares this with src/app and public/), plus Next's own. */
export const RESERVED_SEGMENTS: ReadonlySet<string> = new Set([
  // directory pages and files
  "login", "privacy", "robots.txt", "sitemap.xml", "account", "schedules", "go", "setup", "favicon.ico",
  // the app's other top-level folders (pages and APIs that run under a schedule)
  "admin", "api", "ask", "equity", "manual", "my-requests", "requests", "settings", "staff", "users",
  // public/
  "file.svg", "fonts", "globe.svg", "next.svg", "vercel.svg", "window.svg",
  // Next.js
  "_next", "__nextjs_original-stack-frame",
]);

const DIRECTORY_PAGES: ReadonlySet<string> = new Set(["/", "/login", "/privacy", "/robots.txt", "/sitemap.xml", "/account", "/schedules", "/schedules/manage", "/go", "/setup/restore"]);
// Card #753: /api/server is the server's own settings (Admin › Server), never a schedule's.
const DIRECTORY_API_PREFIXES = ["/api/auth", "/api/backup/initial", "/api/backup/directory", "/api/dir", "/api/server"];

const under = (p: string, prefix: string) => p === prefix || p.startsWith(prefix + "/");

/** Card #719: the companies page, a company's page and a schedule's page (by ids), and nothing deeper. */
const COMPANY_PAGES_RE = /^\/schedules\/companies(\/[A-Za-z0-9_-]+){0,2}$/;

/** Card #733: the Admin area by web address: /admin, /admin/server, /admin/<company> and
 *  /admin/<company>/<schedule>, and nothing deeper. */
const ADMIN_PAGES_RE = /^\/admin(\/[a-z0-9][a-z0-9-]{0,62}){0,2}$/;

/** Card #733: company addresses that /admin/<company> can't show, beyond RESERVED_SEGMENTS:
 *  /admin/server is this server's page. Card #613: /admin/servers and /admin/companies are the full
 *  lists (the deploy check refuses a company that is here or deleted at one of them). */
export const COMPANY_ONLY_RESERVED: ReadonlySet<string> = new Set(["server", "servers", "companies"]);

/** Card #733 slice 2: schedule addresses that /<company>/schedules (a company's schedule list) can't
 *  be. Only "schedules": every other name of RESERVED_SEGMENTS is a harmless schedule address
 *  (/<company>/admin), and a backup from before the Admin area may hold one. */
export const SCHEDULE_ONLY_RESERVED: ReadonlySet<string> = new Set(["schedules"]);

/** Card #733 slice 2: exactly /<company>/schedules, for a name that can be a company's address. Deeper
 *  paths stay schedule addresses, so an old schedule address "schedules" keeps forwarding. */
function isCompanyListPath(p: string): boolean {
  const m = /^\/([^/]+)\/schedules$/.exec(p);
  return !!m && SLUG_RE.test(m[1]) && !RESERVED_SEGMENTS.has(m[1]);
}

/** True for an address that runs with no schedule. */
export function isDirectoryPath(p: string): boolean {
  return DIRECTORY_PAGES.has(p) || COMPANY_PAGES_RE.test(p) || ADMIN_PAGES_RE.test(p) || isCompanyListPath(p) || DIRECTORY_API_PREFIXES.some((x) => under(p, x));
}

export type Address =
  | { kind: "schedule"; company: string; schedule: string; rest: string }
  | { kind: "directory" }
  | { kind: "asset" }
  | { kind: "unprefixed-page" }
  | { kind: "unprefixed-api" };

export function classifyAddress(p: string): Address {
  const segs = p.split("/").filter(Boolean);
  if (isCompanyListPath(p)) return { kind: "directory" };
  if (segs.length >= 2 && !RESERVED_SEGMENTS.has(segs[0]) && SLUG_RE.test(segs[0]) && SLUG_RE.test(segs[1])) {
    return { kind: "schedule", company: segs[0], schedule: segs[1], rest: "/" + segs.slice(2).join("/") };
  }
  if (isDirectoryPath(p)) return { kind: "directory" };
  if (under(p, "/api")) return { kind: "unprefixed-api" };
  if (under(p, "/_next") || /\.[a-z0-9]+$/i.test(segs[segs.length - 1] ?? "")) return { kind: "asset" };
  return { kind: "unprefixed-page" };
}

/** The path /go may send a browser to inside a schedule: a plain same-site schedule page path
 *  (with its query). Anything else (another site, a directory page, an API, an address that
 *  already names a schedule) becomes "/", the schedule's home. */
export function safeGoTarget(to: string | null | undefined): string {
  if (!to || !to.startsWith("/") || to.startsWith("//") || /[\\\u0000-\u001f]/.test(to)) return "/";
  let parsed: URL;
  try { parsed = new URL(to, "http://x.invalid"); } catch { return "/"; }
  if (parsed.origin !== "http://x.invalid") return "/";
  const kind = classifyAddress(parsed.pathname).kind;
  if (kind !== "unprefixed-page") return "/";
  return parsed.pathname + parsed.search;
}

/** Card #612 S3a: where /go sends a signed-in login. `to` has passed safeGoTarget (a page path
 *  without a schedule); `last` is the yosched_last cookie ("<company>/<schedule>"); `mine` the
 *  schedules the login may open. The remembered schedule, if it may still open it; else the only
 *  one, if there is exactly one; the picker when there are several; "none" when there are none. */
export function goDestination(to: string, last: string | undefined, mine: { companySlug: string; slug: string }[]):
  { kind: "schedule"; path: string } | { kind: "picker"; path: string } | { kind: "none" } {
  const at = (s: { companySlug: string; slug: string }) => ({ kind: "schedule" as const, path: `/${s.companySlug}/${s.slug}${to === "/" ? "/" : to}` });
  if (!mine.length) return { kind: "none" };
  const remembered = last ? mine.find((s) => `${s.companySlug}/${s.slug}` === last) : undefined;
  if (remembered) return at(remembered);
  if (mine.length === 1) return at(mine[0]);
  return { kind: "picker", path: `/schedules${to === "/" ? "" : `?to=${encodeURIComponent(to)}`}` };
}

/** Card #612 S3a: an in-app path (basePath-relative) from the address bar, e.g. the login's
 *  callbackUrl; anything else (another site, //host, a backslash or control character) → "/". */
export function safeAppPath(to: string | null | undefined): string {
  if (!to || !to.startsWith("/") || to.startsWith("//") || /[\\\u0000-\u001f]/.test(to)) return "/";
  try {
    const u = new URL(to, "http://x.invalid");
    return u.origin === "http://x.invalid" ? u.pathname + u.search + u.hash : "/";
  } catch {
    return "/";
  }
}
