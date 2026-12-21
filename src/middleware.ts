import NextAuth from "next-auth";
import { authConfig } from "@/lib/auth.config";
import { BASE_PATH } from "@/lib/base-path";
import { CSP_RESPONSE_HEADER, buildCsp, generateNonce } from "@/lib/csp";
import { NextResponse, type NextFetchEvent, type NextMiddleware, type NextRequest } from "next/server";
import { shouldRedirectToPasswordChange, ACCOUNT_PATH, MUST_CHANGE_QUERY } from "@/lib/must-change-password";
import { classifyAddress, SCHEDULE_HEADER, LAST_SCHEDULE_COOKIE, REST_HEADER } from "@/lib/address";
import { hasBearer } from "@/lib/connector-bearer";

const { auth } = NextAuth(authConfig);

// Paths a logged-out visitor (and web-filter categorization crawlers) may reach
// without being bounced to /login. "/" is public because its page renders the
// marketing landing for logged-out visitors and the schedule grid for logged-in
// users; robots.txt/sitemap.xml/privacy give crawlers real, indexable content.
// These are basePath-relative (i.e. what remains after /yosched is stripped).
// Card #314: the first-run restore page and its API (they refuse once any login exists).
const PUBLIC_PATHS = new Set(["/", "/login", "/privacy", "/robots.txt", "/sitemap.xml", "/setup/restore", "/api/backup/initial"]);

// Return the path with the app basePath removed, so the public-path check works
// regardless of whether Next has already stripped basePath from nextUrl.pathname.
function stripBasePath(pathname: string): string {
  if (pathname === BASE_PATH) return "/";
  if (pathname.startsWith(BASE_PATH + "/")) return pathname.slice(BASE_PATH.length);
  return pathname;
}

// Per-request CSP, or null if we could not build one.
//
// 🔴 THIS FAILS OPEN, DELIBERATELY. This middleware runs on `/`, `/privacy`, `/robots.txt` and
// `/sitemap.xml` — all crawled, all indexed. A throw here is a 500 on every one of them, and
// sustained 5xx is how a site actually loses its index entries. A missing CSP header is a
// return to the status quo we shipped for months; a 500 is not. Serving the page always wins
// over serving the policy.
function cspForRequest(): { nonce: string; policy: string } | null {
  try {
    const nonce = generateNonce();
    return { nonce, policy: buildCsp(nonce) };
  } catch {
    return null;
  }
}

// Card #612 S3a: is this path reachable while signed out? Directory sign-in addresses only:
// Auth.js and the sign-in checks under /api/auth (each route checks its own session).
function isPublicPath(path: string): boolean {
  return PUBLIC_PATHS.has(path) || path.startsWith("/api/auth/");
}

// Card #674: Auth.js hands the handler a COPY of the request when AUTH_URL is set (the live
// server sets it): rebuilt from the URL text with the public origin, it has lost Next's basePath, so
// its nextUrl.pathname still carries /yosched and a clone of it rewrites OUTSIDE the app (a 404 for
// every signed-in page). Rewrites therefore start from the request Next gave us; redirects keep the
// copy's public origin, as they always have.
type Handler = (req: Parameters<Parameters<typeof auth>[0]>[0], original: NextRequest) => NextResponse;
export default function middleware(original: NextRequest, ev: NextFetchEvent) {
  const run = auth((req) => handle(req, original)) as unknown as (r: NextRequest, e: NextFetchEvent) => ReturnType<NextMiddleware>;
  return run(original, ev);
}

const handle: Handler = (req, original) => {
  const csp = cspForRequest();
  const withCsp = (res: NextResponse): NextResponse => { if (csp) res.headers.set(CSP_RESPONSE_HEADER, csp.policy); return res; };

  const path = stripBasePath(req.nextUrl.pathname);
  const address = classifyAddress(path);
  // Card #1029 S1: a spreadsheet connector call (a schedule's /api/connector/… carrying a Bearer key) has no
  // sign-in cookie. Card #1094: the connector was removed; the one route left there answers every such call 410
  // with a plain message (it reads nothing), so a macro still installed says why instead of showing a sign-in page.
  // It still goes through the schedule branch below (client headers stripped, the schedule header set).
  const connectorCall = address.kind === "schedule" && (address.rest === "/api/connector" || address.rest.startsWith("/api/connector/")) && hasBearer(req.headers.get("authorization"));
  if (!req.auth && !isPublicPath(path) && !connectorCall) {
    // Build an absolute login URL that explicitly includes the basePath, so the
    // redirect target is correct no matter how Next surfaces the incoming path.
    const loginUrl = new URL(`${BASE_PATH}/login`, req.nextUrl.origin);
    // callbackUrl is basePath-relative and keeps the schedule prefix (S3a) and the query (card #613 3c);
    // the login page enters it with a full page load.
    loginUrl.searchParams.set("callbackUrl", path + req.nextUrl.search);
    return withCsp(NextResponse.redirect(loginUrl));
  }

  // Forced password change: pages only; APIs get a JSON 403 from getSession. Required two-factor
  // setup is NOT decided here (card #321): the token's flag goes stale when an admin turns the
  // requirement off, so the page guard (getPageSession, which reads the database) sends a
  // setup-only session to /account instead.
  const flags = req.auth?.user as { mustChangePassword?: boolean } | undefined;
  const pagePath = address.kind === "schedule" ? address.rest : path;
  if (req.auth && flags?.mustChangePassword === true && shouldRedirectToPasswordChange(pagePath, true, PUBLIC_PATHS)) {
    const accountUrl = new URL(`${BASE_PATH}${ACCOUNT_PATH}`, req.nextUrl.origin);
    accountUrl.searchParams.set(MUST_CHANGE_QUERY, "1");
    return withCsp(NextResponse.redirect(accountUrl));
  }

  // Card #612 S3a: an old, unprefixed schedule address. A page (GET/HEAD) goes through /go,
  // which picks the last or only schedule the person can use; an API is not found (a stale
  // browser bundle must not write to a guessed schedule).
  const isRead = req.method === "GET" || req.method === "HEAD";
  if (address.kind === "unprefixed-api" || (address.kind === "unprefixed-page" && !isRead)) {
    return withCsp(NextResponse.json({ error: "Not found. Reload the page to continue." }, { status: 404 }));
  }
  if (req.auth && (address.kind === "unprefixed-page" || (address.kind === "directory" && path === "/"))) {
    const go = new URL(`${BASE_PATH}/go`, req.nextUrl.origin);
    if (path !== "/") go.searchParams.set("to", path + req.nextUrl.search);
    return withCsp(NextResponse.redirect(go));
  }

  // The request headers forwarded to the app: never a schedule header the client sent; ours
  // only for a schedule address. Next reads the CSP nonce back off the *request's* CSP header
  // when it renders, and stamps it onto its own <script> tags. See src/lib/csp.ts.
  const requestHeaders = new Headers(req.headers);
  requestHeaders.delete(SCHEDULE_HEADER);
  requestHeaders.delete(REST_HEADER);
  if (csp) requestHeaders.set(CSP_RESPONSE_HEADER, csp.policy);

  if (address.kind === "schedule") {
    requestHeaders.set(SCHEDULE_HEADER, `${address.company}/${address.schedule}`);
    // Card #683: only a page remembers where it is (the rest, for forwarding an old address; the
    // last-schedule cookie). An API call from a tab left open on an old address writes neither.
    const isApi = address.rest === "/api" || address.rest.startsWith("/api/");
    const isPage = !isApi && (req.method === "GET" || req.method === "HEAD");
    if (isPage) requestHeaders.set(REST_HEADER, address.rest + req.nextUrl.search);
    const target = original.nextUrl.clone();
    target.pathname = address.rest;
    const res = withCsp(NextResponse.rewrite(target, { request: { headers: requestHeaders } }));
    if (isPage) {
      res.cookies.set(LAST_SCHEDULE_COOKIE, `${address.company}/${address.schedule}`, {
        path: BASE_PATH, httpOnly: true, sameSite: "lax", secure: process.env.NODE_ENV === "production", maxAge: 400 * 24 * 60 * 60,
      });
    }
    return res;
  }

  return withCsp(NextResponse.next({ request: { headers: requestHeaders } }));
};

export const config = {
  // Card #612 S3a: every path, Auth.js included, so a client's schedule header is always stripped.
  // Card #674: "/" is listed on its own because, under the basePath, the pattern below needs a "/"
  // after /yosched and so never matched the home address itself (a signed-in home page was a 404).
  matcher: ["/", "/((?!_next/static|_next/image|favicon.ico).*)"],
};
