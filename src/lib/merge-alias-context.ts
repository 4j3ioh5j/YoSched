/**
 * What a save of other codes or other names is checked against, read inside the save's lock. Shared
 * by the Settings list routes (card #611 slice 3, #629 slice 2) and the one-pairing route (card #993
 * P3b), so both refuse the same texts.
 */
import type { Prisma } from "@/generated/prisma/client";
import { columnHeadersFrom, mergeSettingsFromRow } from "@/lib/merge-settings";

type Tx = Prisma.TransactionClient;

/** Every shift type with its other codes. Releases the other codes of deleted shift types first
 *  (review #3726), so a text a deleted shift held is free again. */
export async function codeAliasContext(tx: Tx) {
  const types = await tx.shiftType.findMany({ select: { id: true, code: true } });
  await tx.mergeCodeAlias.deleteMany({ where: { shiftTypeId: { notIn: types.map((t) => t.id) } } });
  const existing = await tx.mergeCodeAlias.findMany({ select: { id: true, shiftTypeId: true, alias: true, normalized: true, createdAt: true, createdBy: true, createdById: true } });
  return { types, existing };
}

/** Every person with their other names, and the file's own column headers (card #628: an other
 *  name may not equal one, review #3753). */
export async function nameAliasContext(tx: Tx) {
  const [staff, existing, ded, aggs, counts, settingsRow] = await Promise.all([
    tx.staff.findMany({ select: { id: true, initials: true, name: true } }),
    tx.mergeStaffAlias.findMany({ select: { id: true, staffId: true, alias: true, normalized: true, createdAt: true, createdBy: true, createdById: true } }),
    tx.shiftType.findMany({ where: { dedicatedColumn: true }, select: { code: true } }),
    tx.printAggregateColumn.findMany({ select: { label: true } }),
    tx.countColumn.findMany({ select: { label: true } }),
    tx.mergeSettings.findUnique({ where: { id: "default" } }),
  ]);
  const headers = columnHeadersFrom(mergeSettingsFromRow(settingsRow as Record<string, unknown> | null), {
    dedicatedCodes: ded.map((d) => d.code), aggLabels: aggs.map((a) => a.label), countLabels: counts.map((c) => c.label),
  });
  return { staff, existing, headers };
}
