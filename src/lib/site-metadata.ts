import type { Metadata } from "next";
import { canonicalUrl, publicAddress } from "./public-address";

// Card #753 slice G: the pages' metadata, worked out per request from the server's public address (the install value,
// AUTH_URL). Without an address, the absolute parts are left out (never a guessed or stale one): the rest stays.

/** The root layout's metadata. metadataBase makes Open Graph and canonical URLs absolute. */
export function rootMetadata(): Metadata {
  const site = publicAddress()?.siteUrl;
  return {
    ...(site ? { metadataBase: new URL(site) } : {}),
    title: {
      default: "YoSched — Staff Scheduling Software",
      template: "%s · YoSched",
    },
    description:
      "YoSched is staff scheduling software for teams that run around the clock — automated schedule generation, fair shift distribution, time-off requests, and coverage rules.",
    applicationName: "YoSched",
    keywords: [
      "staff scheduling",
      "employee scheduling",
      "shift scheduling software",
      "workforce scheduling",
      "schedule generator",
      "shift management",
    ],
    openGraph: {
      title: "YoSched — Staff Scheduling Software",
      description:
        "Automated, fair, and flexible staff scheduling. Smarter schedules and happier teams.",
      ...(site ? { url: site } : {}),
      siteName: "YoSched",
      type: "website",
    },
  };
}

/** A page's own metadata plus its canonical address, when the server has a public address. */
export function pageMetadata(route: string, extra: Metadata = {}): Metadata {
  const canonical = canonicalUrl(route);
  return canonical ? { ...extra, alternates: { canonical } } : { ...extra };
}
