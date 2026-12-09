import type { ExportPreview } from "./merge-export-diff";

// Card #842: the words for what "Download the merged file" will change (pure, for the panel and the tests).

export const changesWord = (n: number) => (n === 1 ? "1 change" : `${n} changes`);

/** One line under the buttons: the total, then the parts the schedule marks and the rest. */
export function previewSummary(p: ExportPreview): string {
  if (p.total === 0) return "The merged file will be the same as your file.";
  const parts = [
    p.cellCount ? `${p.cellCount} ${p.cellCount === 1 ? "person's day" : "people's days"} (marked "code →" on the schedule)` : "",
    p.otherCount ? `${p.otherCount} in other columns` : "",
    p.removedCount ? `${p.removedCount} no longer in the file` : "",
    p.outsideCount ? `${p.outsideCount} on ${p.outsideCount === 1 ? "a day" : "days"} outside the printed months` : "",
  ].filter(Boolean);
  const head = `${p.layout === "yosched" ? "The download is a new file in YoSched's layout. " : ""}${p.total === 1 ? "1 cell of your file will change" : `${p.total} cells of your file will change`}`;
  const cut = p.truncated ? ` Only the first ${p.cells.length} of ${p.cellCount} people's days can be marked.` : "";
  return `${head}${parts.length ? `: ${parts.join(", ")}` : ""}.${cut}`;
}

/** The schedule's "code →" marks: the merged file's new text, by `staffId:date` (the grid's cell key). */
export function outboundMarks(p: ExportPreview | null | undefined): Map<string, string> {
  return new Map((p?.cells ?? []).map((c) => [`${c.staffId}:${c.date}`, c.value]));
}

/** A preview answer counts only while it is the newest one asked and FM still shows, outside Live. */
export function previewAnswerApplies(asked: number, newest: number, fmOn: boolean, live: boolean): boolean {
  return asked === newest && fmOn && !live;
}
