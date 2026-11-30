/**
 * Card #611 slice 6b-2b: what a downloaded merged file holds differently from the upload, per
 * person and day, exactly as the file holds it: "sent, not confirmed" until the user marks THIS
 * download as saved in place of the original. Each cell carries the agreed value's revision when the file was
 * made, so a confirmation never overwrites an agreement made since (review #3654).
 */
import type { ExportScheduleInput } from "./print-month-model";
import type { MatchResult } from "./merge-file-match";
import { printedTextsByDate } from "./merge-export";
import type { OriginalWrite } from "./merge-original";

export type SentCell = { staffId: string; date: string; value: string | null; baselineRevision: string | null };

function uploadValue(match: Pick<MatchResult, "staffCells">, key: string): string | null {
  const v = match.staffCells.get(key)?.value;
  if (!v || v.kind === "blank") return null;
  return v.kind === "code" ? v.shiftTypeId : `unknown:${v.text}`; // an unknown code differs from every shift
}

/** YoSched's layout: every printed person-day of the range whose value differs from the upload. */
export function sentCellsYoSched(
  input: ExportScheduleInput, range: { start: string; end: string }, now: Date,
  match: Pick<MatchResult, "staffCells">, revisions: ReadonlyMap<string, string | null>,
): SentCell[] {
  const idByInitials = new Map(input.staff.map((p) => [p.initials, p.id] as const));
  const shift = new Map<string, string>(input.assignments.map((x) => [`${x.staffId}|${x.date}`, x.shiftTypeId]));
  const out: SentCell[] = [];
  for (const [iso, cols] of printedTextsByDate(input, range, now).byDate) {
    for (const key of cols.keys()) {
      if (!key.startsWith("staff:")) continue;
      const staffId = idByInitials.get(key.slice(6));
      if (!staffId) continue;
      const k = `${staffId}|${iso}`;
      const value = shift.get(k) ?? null;
      if (value !== uploadValue(match, k)) out.push({ staffId, date: iso, value, baselineRevision: revisions.get(k) ?? null });
    }
  }
  return out.sort((a, b) => (a.date === b.date ? a.staffId.localeCompare(b.staffId) : a.date.localeCompare(b.date)));
}

/** The original layout: only the person cells the writer really wrote (blanks left alone and
 *  columns it did not write record nothing). */
export function sentCellsOriginal(writes: readonly OriginalWrite[], revisions: ReadonlyMap<string, string | null>): SentCell[] {
  const out = new Map<string, SentCell>();
  for (const w of writes) {
    if (!w.staffId) continue;
    const k = `${w.staffId}|${w.date}`;
    out.set(k, { staffId: w.staffId, date: w.date, value: w.shiftTypeId, baselineRevision: revisions.get(k) ?? null });
  }
  return [...out.values()];
}
