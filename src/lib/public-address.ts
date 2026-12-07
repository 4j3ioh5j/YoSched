import { BASE_PATH } from "./base-path";

// Card #753 slice G: the server's public address is ONE install value, AUTH_URL in the server's settings file (the
// systemd EnvironmentFile, also read by the build). Auth.js reads the same line for every redirect it builds, so the
// app's own address (canonical tags, sitemap, robots, Admin › Server) and the sign-in redirects can never disagree.
// It is read on every call (the server reads the file when it starts), never kept in a module constant.
//
// Strict: an http or https ORIGIN only (no path but "/", no user or password, no query or hash). Auth.js reads the
// same value and takes any path in it as its own route base: AUTH_URL ending in /yosched answers 400 on every sign-in
// route (code review, card #753 G plan r1). Anything else is null, and callers leave the address out, never guess.

export type PublicAddress = { origin: string; siteUrl: string };

export function parsePublicAddress(raw: string | undefined | null): PublicAddress | null {
  const text = (raw ?? "").trim();
  if (!text) return null;
  let u: URL;
  try { u = new URL(text); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  if (u.username || u.password || u.search || u.hash || text.includes("#") || text.includes("?")) return null;
  if (u.pathname !== "/") return null;
  return { origin: u.origin, siteUrl: `${u.origin}${BASE_PATH}` };
}

/** The server's public address now, or null when the install has none (or a wrong one). */
export function publicAddress(): PublicAddress | null {
  return parsePublicAddress(process.env.AUTH_URL);
}

// Absolute canonical URL for a basePath-relative route ("/" -> the app root), or null when the server has no public
// address. Canonical tags, og:url and sitemap entries all go through here so they can never disagree about the
// trailing slash: `/yosched` and `/yosched/` are distinct URLs to a crawler. The route is checked first, address or
// not, so a wrong call fails the same way everywhere.
export function canonicalUrl(routePath: string = "/"): string | null {
  if (!routePath.startsWith("/")) {
    throw new Error(`canonicalUrl: route must start with "/" (got ${JSON.stringify(routePath)})`);
  }
  const site = publicAddress()?.siteUrl;
  if (!site) return null;
  const trimmed = routePath.replace(/\/+$/, "");
  return trimmed === "" ? site : `${site}${trimmed}`;
}
