// Card #854 (the owner): "Spread out as much as possible" spaces a person's marked shifts within
// their SPACING GROUP (a name set on each shift in Settings). '' is the default group, shown as
// "Main"; a typed "Main" in any case is the same group (review #5786). Shifts in different
// groups only keep a short preferred gap (Settings › Scheduler tuning › spreadMixGapDays).
// One home for the key, the stored form, the write check and the mixed-group weight, used by
// the Settings page, the shift-type API and the engine alike.

export const SPREAD_GROUP_MAX = 30;
export const MAIN_GROUP_LABEL = "Main";

/** The stored form: trimmed, its case kept; "Main" in any case is stored as '' (the default). */
export function normalizeSpreadGroup(v: string): string {
  const t = v.trim();
  return t.toLowerCase() === MAIN_GROUP_LABEL.toLowerCase() ? "" : t;
}

/** The grouping key: trimmed and case-blind; Main, '', a missing or a bad value are all ''. */
export function spreadGroupKey(v: unknown): string {
  return typeof v === "string" ? normalizeSpreadGroup(v).toLowerCase() : "";
}

/** The plain reason a write is refused, or null. Only checks the key when it is present. */
export function spreadGroupError(data: Record<string, unknown>): string | null {
  if (!("spreadGroup" in data)) return null;
  const v = data.spreadGroup;
  if (typeof v !== "string") return "Spacing group must be text";
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(v)) return "Spacing group can't hold line breaks or control characters";
  if (v.trim().length > SPREAD_GROUP_MAX) return `Spacing group must be at most ${SPREAD_GROUP_MAX} characters`;
  return null;
}

/**
 * How much a marked shift of ANOTHER group `d` days away counts against a day, with the gap
 * `gap` (keep them at least `gap` days apart; 0 or 1 = off). The one weight placement and the
 * repairs both use, so they rank the same way (review #5784): one neighbor a day away outweighs
 * two neighbors two days away.
 */
export function mixWeight(d: number, gap: number): number {
  return d >= 1 && d < gap ? (gap + 1 - d) ** 2 : 0;
}
