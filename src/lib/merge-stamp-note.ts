/**
 * Card #1030 S3: the import dialog's one-line note about a workbook's YoSched stamp, from the
 * review's `stamp` (merge-stamp.ts). Pure: no React, no database.
 *
 * - confirmed: the import marked the stamp's export as saved. The note stays for the same export
 *   while this upload is compared again (those reviews answer "already"), until another file is
 *   picked or a review answers anything else (after an Undo it answers "manual").
 * - unknown, other-file, unreadable: the file is compared as before; the note says why.
 * - already, manual, none, or a reply this browser does not know: no note.
 */
import { formatClock, wallClock } from "./time-zone";

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Dec 17, 06:52 PST": when the export was made, 24-hour, in the app's time zone (card #320). */
export function exportedWhen(at: string, zone: string): string {
  const t = new Date(at);
  if (Number.isNaN(t.getTime())) return "";
  return `${MON[wallClock(t, zone).month - 1]} ${wallClock(t, zone).day}, ${formatClock(t, zone)}`;
}

/** The note kept from a review that confirmed the export (for the "already" reviews after it). */
export type StampKept = { exportId: string; text: string };

const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null ? (v as Record<string, unknown>) : null);
const count = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

export function stampNote(stamp: unknown, kept: StampKept | null, zone: string): { text: string; kept: StampKept | null } | null {
  const s = obj(stamp);
  if (!s) return null;
  if (s.state === "confirmed" && typeof s.exportId === "string" && typeof s.exportedAt === "string") {
    const agreed = count(s.agreed) ?? 0;
    const skipped = count(s.skipped) ?? 0;
    const when = exportedWhen(s.exportedAt, zone);
    const text = `This file is YoSched's export of ${when || "an earlier date"}. Importing it marked that export as saved (${agreed} value${agreed === 1 ? "" : "s"} agreed${skipped > 0 ? `, ${skipped} left as they were` : ""}). It is listed under More ▾ › Import history and Undo.`;
    return { text, kept: { exportId: s.exportId, text } };
  }
  if (s.state === "already") return kept && kept.exportId === s.exportId ? { text: kept.text, kept } : null;
  if (s.state === "unknown") {
    const days = count(s.keptDays);
    return { text: `This file carries a YoSched export stamp YoSched no longer has${days !== null ? ` (exports are kept ${days} day${days === 1 ? "" : "s"})` : ""}. It is compared as before.`, kept: null };
  }
  if (s.state === "other-file") {
    const label = typeof s.fileLabel === "string" && s.fileLabel !== "" ? s.fileLabel : "another file";
    return { text: `This file's stamp belongs to an export of ${label}. It is compared as before, without it.`, kept: null };
  }
  if (s.state === "unreadable") return { text: "This file's YoSched stamp could not be read. It is compared as before.", kept: null };
  return null;
}
