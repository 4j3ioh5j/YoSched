import { ownRequestFieldError } from "./own-request-next-day";
import { shareFieldsError } from "./shift-share-link";
import { normalizeSpreadGroup, spreadGroupError } from "./spread-groups";
// Shared by the shift-type PUT and the activation POST (card #75).
// Editable columns. PUT is a partial update — only keys actually present in the
// request body are written, so omitting a field leaves it untouched (rather than
// resetting it to a default). The Settings UI sends the full object; other
// callers can safely PATCH a subset.
// Not "sortOrder" (card #1331): only the reorder route writes it. A page keeps the places it loaded with, so a save after
// a drag would put the shift back.
export const SHIFT_TYPE_EDITABLE_FIELDS = [
  "name", "code", "defaultHours", "defaultHoursWeekend", "defaultHoursHoliday",
  "countsTowardFte", "countsAsHolidayWork",
  "isLeave", "isPaid", "category", "color", "printBackgroundColor",
  "schedulePriority", "isOffShift", "isFillShift", "weekendPaired", "holidayWeekendPaired", "spreadOverMonth", "spreadGroup", "evenAcrossMonths",
  "distributeBy", // card #1327
  "shareLimit", "shareWithShiftId", "shareRequestsOver", "pairedWeekendCount", // card #1261
  "shareAllDays", "sharePreferredFirst", "shareFewDaysFirst", "shareExtraRequestsTie", "singleForHours", // card #1266
  "ownRequestsOverNext", // card #1303
  "minGapDays", "minGapStrength",
  "ignoresWorkingDays", "autoSchedulable", "hotkey", "dedicatedColumn",
  "boldOnSchedule",
] as const;

// Accept only null or a #rrggbb hex string for the print background; any other value
// (malformed direct-API input) is coerced to null. The settings UI only emits valid hex.
export function sanitizePrintBg(v: unknown): string | null {
  return typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v) ? v : null;
}


// Card #260: "at least N days between two of this shift for one person". null = off; N is a
// whole number 2..60 (1 would mean nothing: two of a shift are always ≥ 1 day apart).
export const MIN_GAP_LIMITS = { min: 2, max: 60 } as const;
export const MIN_GAP_STRENGTHS = ["rule", "preference"] as const;
/** The error to answer 400 with, or null. Only checks the keys that are present. */
export function minGapError(data: Record<string, unknown>): string | null {
  if ("minGapDays" in data) {
    const v = data.minGapDays;
    if (v !== null && !(typeof v === "number" && Number.isInteger(v) && v >= MIN_GAP_LIMITS.min && v <= MIN_GAP_LIMITS.max)) {
      return `Minimum days between two must be blank or a whole number between ${MIN_GAP_LIMITS.min} and ${MIN_GAP_LIMITS.max}`;
    }
  }
  if ("minGapStrength" in data && !(MIN_GAP_STRENGTHS as readonly unknown[]).includes(data.minGapStrength)) {
    return "Minimum days between two must be Hard or Prefer";
  }
  return null;
}

// Card #854: one check for every shift write (PUT, create, the activation save), and the stored
// form of the fields that are normalized on the way in.
export function shiftFieldsError(data: Record<string, unknown>): string | null {
  return minGapError(data) ?? spreadGroupError(data) ?? shareFieldsError(data) ?? ownRequestFieldError(data);
}

/** Normalizes, in place, the fields of an (already checked) update that have a stored form. */
export function normalizeShiftFields(update: Record<string, unknown>, data: Record<string, unknown>): void {
  if ("printBackgroundColor" in update) update.printBackgroundColor = sanitizePrintBg(data.printBackgroundColor);
  if ("spreadGroup" in update) update.spreadGroup = normalizeSpreadGroup(String(data.spreadGroup));
}
