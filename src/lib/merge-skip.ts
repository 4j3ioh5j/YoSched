/**
 * Card #993 P3b: "Don't import" for a code or a name YoSched could not read. Sent as the value in this
 * upload's codes / names maps (normalized text → this), it means "never read this text in this merge",
 * not even through a remembered pairing (review #7102: leaving it out falls back to the remembered one).
 * No shift type or staff id can take this form, so a server without P3b refuses it ("no longer exists")
 * instead of reading the cells.
 */
export const MERGE_SKIP = "!skip";

/** Card #993 P3c: the most texts of one kind (codes, names) remembered as "Don't import" (a bound on
 *  what every merge loads). */
export const SKIP_TEXTS_MAX = 500;

/** Card #993 P3c: what the cells Don't import left unread are called. */
export function notImportedText(n: number): string {
  return `${n} ${n === 1 ? "cell" : "cells"} not imported: set to Don't import.`;
}

/** Card #993 P3c: the cells not imported over the open imports (an older server sends none: 0). */
export function pendingNotImported(imports: readonly { notImported?: number }[]): number {
  let n = 0;
  for (const i of imports) if (typeof i.notImported === "number" && Number.isInteger(i.notImported) && i.notImported > 0) n += i.notImported;
  return n;
}

/** Card #993 P3c (review #7115 W4): the note the schedule keeps after Show closes the dialog. An upload
 *  with nothing to show is stored closed, so the bar's count (open imports) never has its cells: the
 *  note says them. */
export function stagedMergeNote(r: { pending: number; notes: number; notRemembered?: string; notImported?: number; agreementUnrecorded?: boolean; keptYosched?: number }): string | null {
  const parts: string[] = [];
  if (r.notRemembered) parts.push(r.notRemembered);
  const ni = r.notImported ?? 0;
  const kept = r.keptYosched ?? 0;
  // Card #1015: cells changed only in YoSched that the Show kept (Settings › File merge); the bar never has them.
  const keptText = kept > 0 ? `${kept} ${kept === 1 ? "cell" : "cells"} changed only in YoSched ${kept === 1 ? "was" : "were"} kept as YoSched has ${kept === 1 ? "it" : "them"} (Settings › File merge)` : "";
  if (r.pending === 0 && r.notes === 0 && (ni > 0 || kept > 0)) parts.push(["Nothing to show from the file.", ni > 0 ? notImportedText(ni) : "", keptText].filter(Boolean).join(" "));
  else if (keptText) parts.push(keptText);
  // Card #993 P5-3 (review #7168 W4): a server before P5-1 records no agreement on Show.
  if (r.agreementUnrecorded) parts.push("This YoSched did not record where the file already agrees: the next merge of this file may call those cells a first merge.");
  return parts.length ? parts.join(" · ") : null;
}
