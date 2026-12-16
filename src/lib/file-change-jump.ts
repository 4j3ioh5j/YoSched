/**
 * Card #993 P3a: after "Show on schedule" the grid goes to the first change. In the month shown it
 * jumps at once; else it opens that month and jumps once exactly that month is shown. Another month
 * shown first (the user moved) or Live drops the jump, so a late load never moves the user.
 */
import { monthParam } from "./approval-bar";
import type { FirstChange } from "./merge-show-now";

export type PendingJump = FirstChange & { key: string };

/** `viewKey`: the month shown ("YYYY-MM"). A change in its padding days opens its own month: the
 *  File changes bar and its buttons act on the month shown (staging trial). */
export function planJump(first: FirstChange, viewKey: string): { kind: "here" } | { kind: "month"; year: number; month: number; key: string } {
  const year = Number(first.date.slice(0, 4));
  const month = Number(first.date.slice(5, 7)) - 1;
  const key = monthParam(year, month);
  if (key === viewKey) return { kind: "here" };
  return { kind: "month", year, month, key };
}

export function jumpStep(p: PendingJump | null, viewKey: string, liveMode: boolean): "none" | "jump" | "drop" {
  if (!p) return "none";
  if (liveMode || p.key !== viewKey) return "drop";
  return "jump";
}
