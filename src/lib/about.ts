// Card #230: the values Settings › About YoSched shows, validated. Input comes from the
// build (see build-info.ts). Anything missing or malformed is null — the page shows
// it as unknown, never a guessed date, year or link.

import { formatDateTimeZoned } from "./time-zone";
import type { DateFormatKey } from "./date-format";

export type AboutInput = {
  version?: string;
  commit?: string;
  committedAt?: string;
  /** Card #856: when the server built this version (YOSCHED_BUILT_AT). */
  builtAt?: string;
  makerName?: string;
  makerUrl?: string;
};

export type About = {
  version: string | null;
  build: string | null;
  /** YYYY-MM-DD: the release commit's own calendar date (its timezone, not UTC). */
  releaseDate: string | null;
  /** Card #856: the instant this version went live (ISO, UTC): the build time, else the release
   *  commit's time, else null. Shown in the schedule's time zone. */
  releasedAt: string | null;
  copyrightYear: number | null;
  makerName: string | null;
  makerUrl: string | null;
};

const VERSION = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const SHA = /^[0-9a-f]{7,40}$/;
const ISO = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function realDate(y: number, m: number, d: number): boolean {
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function httpsUrl(raw: string | undefined): string | null {
  const s = raw?.trim();
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" && u.hostname ? s : null;
  } catch {
    return null;
  }
}

/** A well-formed ISO time on a real calendar date → the same instant in UTC ISO; else null. */
function instant(raw: string | undefined): string | null {
  const m = ISO.exec(raw?.trim() ?? "");
  if (!m || !realDate(+m[1], +m[2], +m[3])) return null;
  const t = Date.parse(raw!.trim());
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

/** Card #856: "<date in the date-format setting> 13:40 PST" in `zone`; null when unknown. */
export function releasedText(releasedAt: string | null, zone: string, df: DateFormatKey): string | null {
  if (!releasedAt) return null;
  const t = Date.parse(releasedAt);
  return Number.isFinite(t) ? formatDateTimeZoned(new Date(t), zone, df) : null;
}

export function aboutInfo(input: AboutInput): About {
  const version = input.version?.trim() ?? "";
  const commit = input.commit?.trim() ?? "";
  const m = ISO.exec(input.committedAt?.trim() ?? "");
  const releaseDate = m && realDate(+m[1], +m[2], +m[3]) ? `${m[1]}-${m[2]}-${m[3]}` : null;
  const makerName = input.makerName?.trim() ?? "";
  return {
    version: VERSION.test(version) ? version : null,
    build: SHA.test(commit) ? commit : null,
    releaseDate,
    releasedAt: instant(input.builtAt) ?? instant(input.committedAt),
    copyrightYear: releaseDate ? Number(releaseDate.slice(0, 4)) : null,
    makerName: makerName || null,
    makerUrl: httpsUrl(input.makerUrl),
  };
}
