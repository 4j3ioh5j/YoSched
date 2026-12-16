/**
 * Card #1018 L2b (mockup M1b rev 4, approved by the owner 12-16): the Discrepancies window. The file's
 * questions are answered in their own window over "Merge with file", on a draft: Save writes the draft
 * back (and the review is compared again only when it changed), Cancel drops it. Pure, so the rules
 * are tested (src/lib/__tests__/merge-discrepancies-1018.test.ts).
 */
import { footerText, reconcileQ, reconcileRows, rowsLeft, type KeptQuestions, type ReconcileState, type Row } from "@/lib/merge-reconcile";

/** The four answer maps, compared as JSON with sorted keys (an object's key order is not a change). */
function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
  return v;
}

export function answersChanged(a: ReconcileState, b: ReconcileState): boolean {
  return (["codes", "names", "columns", "dateCols"] as const).some((k) => JSON.stringify(canon(a[k])) !== JSON.stringify(canon(b[k])));
}

/** The window's footer: Save stays gray while a row is unanswered or two columns clash. */
export function discFooter(rows: readonly Row[]): { saveOff: boolean; text: string } {
  const left = rowsLeft(rows);
  if (left === 0) return { saveOff: false, text: "" };
  if (rows.some((r) => r.kind === "column" && r.conflict)) return { saveOff: true, text: footerText(rows) };
  return { saveOff: true, text: `${left} left to answer` };
}

/** What Show does. The shown questions open the window only while they belong to the current inputs
 *  (review #7279 W1: a change of months after Cancel keeps the older questions in memory, and every
 *  input change drops the review): otherwise Show compares first and the reply decides. */
export function showAction(o: { left: number; reviewCurrent: boolean }): "open" | "compare" {
  return o.left > 0 && o.reviewCurrent ? "open" : "compare";
}

/** The questions a compare's reply leaves unanswered, with the answers that request sent. */
export function replyRowsLeft(kept: KeptQuestions, sent: ReconcileState): number {
  return rowsLeft(reconcileRows(reconcileQ(kept), sent));
}
