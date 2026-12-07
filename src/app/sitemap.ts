import type { MetadataRoute } from "next";
import { canonicalUrl } from "@/lib/public-address";

// Serves /yosched/sitemap.xml — the list of public URLs we want crawlers to know about.
// Only the unauthenticated pages belong here; the app itself is behind login.
//
// Every URL goes through canonicalUrl() so a sitemap entry can never disagree with the
// page's own <link rel="canonical">. (It used to list the root as ".../yosched/", with a
// trailing slash the canonical does not have — two URLs for one page.)
//
// /login is deliberately absent: it is noindex, and listing a noindex URL in a sitemap is
// a contradictory signal.
// Card #753 slice G: worked out per request, so it follows the public address the running server started with.
export const dynamic = "force-dynamic";

export default function sitemap(): MetadataRoute.Sitemap {
  const home = canonicalUrl("/");
  const privacy = canonicalUrl("/privacy");
  // No public address: no entries (a sitemap entry must be absolute, and the app never guesses an address).
  if (!home || !privacy) return [];
  return [
    { url: home, changeFrequency: "monthly", priority: 1 },
    { url: privacy, changeFrequency: "yearly", priority: 0.3 },
  ];
}
