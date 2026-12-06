import { SLUG_RE, RESERVED_SEGMENTS, SCHEDULE_ONLY_RESERVED } from "@/lib/address";

// Card #612 S3b: the name and address a server administrator gives a new or copied schedule.

export type ScheduleInput = { name: string; slug: string };

/** The cleaned name and slug, or a message saying what to fix. */
export function checkScheduleInput(raw: { name?: unknown; slug?: unknown }): ScheduleInput | { error: string } {
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const slug = typeof raw.slug === "string" ? raw.slug.trim().toLowerCase() : "";
  if (name.length < 1 || name.length > 80) return { error: "Give the schedule a name of 1 to 80 characters." };
  if (!SLUG_RE.test(slug)) return { error: "The address may use lowercase letters, digits and dashes, and must start with a letter or digit." };
  // Card #733 slice 2: "schedules" is also /<company>/schedules, a company's schedule list.
  if (RESERVED_SEGMENTS.has(slug) || SCHEDULE_ONLY_RESERVED.has(slug)) return { error: `"${slug}" is reserved. Choose another address.` };
  return { name, slug };
}
