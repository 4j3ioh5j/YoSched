/**
 * Card #993 P3a: after "Show on schedule" the grid goes to the first change. On the shown days it
 * jumps at once; else it opens that month and jumps once exactly that month is shown. Another month
 * shown first (the user moved) or Live drops the jump, so a late load never moves the user.
 */
import { monthParam } from "./approval-bar";
import type { FirstChange } from "./merge-show-now";

export type PendingJump = FirstChange & { key: string };

export function planJump(first: FirstChange, shown: readonly string[]): { kind: "here" } | { kind: "month"; year: number; month: number; key: string } {
  if (shown.includes(first.date)) return { kind: "here" };
  const year = Number(first.date.slice(0, 4));
  const month = Number(first.date.slice(5, 7)) - 1;
  return { kind: "month", year, month, key: monthParam(year, month) };
}

export function jumpStep(p: PendingJump | null, viewKey: string, liveMode: boolean): "none" | "jump" | "drop" {
  if (!p) return "none";
  if (liveMode || p.key !== viewKey) return "drop";
  return "jump";
}
