/**
 * Card #611 slice 4: what a merge review is built from. chooseLayout and staffWithAliases are
 * pure; loadReviewInputs reads everything in ONE repeatable-read transaction, so the file is
 * compared with a single moment of YoSched. Nothing here writes.
 */
import { Prisma } from "@/generated/prisma/client";
import { prisma } from "./prisma";
import { headerSignature } from "./merge-layouts";
import type { SheetHeaders } from "./merge-file-match";

export type LayoutChoice<L> = {
  layout: L | null;
  why: "one" | "none-saved" | "no-match" | "two-match" | "sheets-differ" | "no-headers";
  /** sheets-differ: the schedule sheets, in file order. */
  sheets?: string[];
};

/** One layout per file: used only when every schedule sheet (a sheet with a date header,
 *  including one the matcher will skip) has the same headers and exactly one saved layout was
 *  made from them. Anything else uses no layout and says why. */
export function chooseLayout<L extends { headerSignature: string }>(found: readonly SheetHeaders[], layouts: readonly L[]): LayoutChoice<L> {
  const schedule = found.filter((h) => h.headerRow >= 0);
  if (schedule.length === 0) return { layout: null, why: "no-headers" };
  const sigs = new Set(schedule.map((h) => headerSignature(h.headers)));
  if (sigs.size > 1) return { layout: null, why: "sheets-differ", sheets: schedule.map((h) => h.sheet) };
  if (layouts.length === 0) return { layout: null, why: "none-saved" };
  const [sig] = sigs;
  const hits = layouts.filter((l) => l.headerSignature === sig);
  if (hits.length === 0) return { layout: null, why: "no-match" };
  if (hits.length > 1) return { layout: null, why: "two-match" };
  return { layout: hits[0], why: "one" };
}

export function staffWithAliases(
  staff: readonly { id: string; initials: string; name: string }[],
  aliases: readonly { staffId: string; alias: string }[],
) {
  return staff.map((s) => ({ ...s, aliases: aliases.filter((a) => a.staffId === s.id).map((a) => a.alias) }));
}

export const REVIEW_TX = { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, timeout: 30_000, maxWait: 15_000 };

/** Runs `read` in one repeatable-read transaction; every loader inside uses `tx`. */
export function inReviewSnapshot<T>(read: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
  return prisma.$transaction(read, REVIEW_TX);
}
