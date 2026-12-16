/**
 * Card #611 slice 3: the database side of Settings › File merge, shared by its routes. Every
 * edit names the time the page loaded the record (`updatedAtAtLoad`) and is written with a
 * compare-and-set on it, so a page opened before someone else saved is refused, never merged.
 */
import { NextResponse } from "next/server";
import { prisma } from "./prisma";
import type { LayoutInput, LayoutTargets } from "./merge-layouts";
import type { Prisma } from "@/generated/prisma/client";

import { FILE_NAME_MAX } from "./merge-file-name";
export { FILE_NAME_MAX };

/** Card #648 (review #3833): the name the server keeps for a file, for a reply that names it (a
 *  retry may replay a file made under an earlier name). Null when there is none or it is gone. */
export async function fileLabelOf(fileId: string | null): Promise<string | null> {
  if (!fileId) return null;
  return (await prisma.mergeFile.findUnique({ where: { id: fileId }, select: { name: true } }))?.name ?? null;
}
/** One lock for every write of other header names: a name may belong to one person only. */
export const MERGE_ALIAS_LOCK_KEY = "merge-aliases"; // card #612: schedule-scoped lock namespace
export const MERGE_CODE_ALIAS_LOCK_KEY = "merge-code-aliases"; // card #629 slice 2; #612 namespace

type Tx = Pick<typeof prisma, "staff" | "shiftType" | "printAggregateColumn" | "countColumn">;

export const bad = (error: string, status = 400) => NextResponse.json({ error }, { status });
export const stale = (what: string) =>
  bad(`Someone else changed ${what} after this page loaded it. Reload the page and make your change again.`, 409);

export function isUniqueViolation(e: unknown): boolean {
  return !!e && typeof e === "object" && (e as { code?: unknown }).code === "P2002";
}

/** The time the page loaded the record: an ISO time, or null when it saw none. */
export function parseStamp(v: unknown): { ok: true; value: Date | null } | { ok: false } {
  if (v === null) return { ok: true, value: null };
  if (typeof v !== "string") return { ok: false };
  const d = new Date(v);
  return Number.isNaN(d.getTime()) || d.toISOString() !== v ? { ok: false } : { ok: true, value: d };
}

export async function readBody(req: Request): Promise<Record<string, unknown> | null> {
  const b = await req.json().catch(() => null);
  return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
}

/** A file identity's name and layout, as sent. The layout must still exist (checked by the caller). */
export function parseFileIdentity(b: Record<string, unknown>): { ok: true; name: string; layoutId: string | null } | { ok: false; error: string } {
  const name = typeof b.name === "string" ? b.name.trim().replace(/\s+/g, " ") : "";
  if (!name) return { ok: false, error: "Give the file a name." };
  if (name.length > FILE_NAME_MAX) return { ok: false, error: `Use at most ${FILE_NAME_MAX} characters for the file's name.` };
  const layoutId = b.layoutId ?? null;
  if (layoutId !== null && typeof layoutId !== "string") return { ok: false, error: "Choose a layout from the list." };
  return { ok: true, name, layoutId };
}

/** What a saved layout's columns may point at now: every person, each shift with its own
 *  column, each combined column and each count column. */
export async function loadLayoutTargets(tx: Tx): Promise<LayoutTargets> {
  const [staff, shifts, aggs, counts] = await Promise.all([
    tx.staff.findMany({ select: { id: true } }),
    tx.shiftType.findMany({ where: { dedicatedColumn: true }, select: { id: true } }),
    tx.printAggregateColumn.findMany({ select: { id: true } }),
    tx.countColumn.findMany({ select: { id: true } }),
  ]);
  return {
    staffIds: staff.map((s) => s.id),
    dedIds: shifts.map((s) => s.id),
    aggIds: aggs.map((a) => a.id),
    countIds: counts.map((c) => c.id),
  };
}

export const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : null);

type LayoutRow = { id: string; name: string; headerSignature: string; columns: unknown; dateCol: number | null; csvDelimiter: string | null; csvEncoding: string | null; updatedAt: Date };

/** A saved layout as the page reads it. */
export function layoutOut(l: LayoutRow) {
  return { id: l.id, name: l.name, headerSignature: l.headerSignature, columns: l.columns, dateCol: l.dateCol, csvDelimiter: l.csvDelimiter, csvEncoding: l.csvEncoding, updatedAt: iso(l.updatedAt) };
}

/** A parsed layout as Prisma writes it (columns are JSON). */
export function layoutData(v: LayoutInput) {
  return { ...v, columns: v.columns as unknown as Prisma.InputJsonValue };
}

/** A layout deleted between the check and the write fails the foreign key. */
export function isMissingReference(e: unknown): boolean {
  return !!e && typeof e === "object" && (e as { code?: unknown }).code === "P2003";
}

/** A file identity as the page reads it, with how many agreed values it holds. */
export function fileOut(f: { id: string; name: string; layoutId: string | null; updatedAt: Date; _count: { baselines: number; columns?: number } }) {
  // Card #1021: columnCount, the column answers (and date column) the file remembers.
  return { id: f.id, name: f.name, layoutId: f.layoutId, updatedAt: iso(f.updatedAt), agreedCount: f._count.baselines, columnCount: f._count.columns ?? 0 };
}
