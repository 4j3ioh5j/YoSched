// Card #1308: the record of deleted requests. A deletion writes its record in the transaction that
// deletes the request, and a restore removes it in the transaction that creates the request again,
// so a request is always in exactly one of the two tables.
import type { Prisma } from "@/generated/prisma/client";
import { randomUUID } from "node:crypto";

type Tx = Prisma.TransactionClient;

export type DeletedRow = {
  id: string; staffId: string; startDate: Date; endDate: Date; kind: string; shiftTypeIds: string[]; leaveShiftTypeId: string | null;
  offStrategyOrder: string[]; strength: string; status: string; autoApproved: boolean; source: string; receivedAt: Date;
  approvedAt: Date | null; approvedBy: string | null; notes: string | null; createdAt: Date;
};

/** The record named by a Restore is gone or belongs to an older deletion: nothing was written. */
export class RecordGone extends Error {
  constructor() {
    super("deleted-request-gone");
    this.name = "RecordGone";
  }
}

/** Record one deleted request. `row` is what the delete returned, never an earlier read. */
export async function recordDeletion(tx: Tx, row: DeletedRow, deletedBy: string | null | undefined): Promise<void> {
  const data = {
    deletionId: randomUUID(),
    staffId: row.staffId, startDate: row.startDate, endDate: row.endDate, kind: row.kind, shiftTypeIds: row.shiftTypeIds,
    leaveShiftTypeId: row.leaveShiftTypeId, offStrategyOrder: row.offStrategyOrder, strength: row.strength, status: row.status,
    autoApproved: row.autoApproved, source: row.source, receivedAt: row.receivedAt, approvedAt: row.approvedAt, approvedBy: row.approvedBy,
    notes: row.notes, createdAt: row.createdAt, deletedAt: new Date(), deletedBy: deletedBy ?? null,
  };
  // A record can already be there only after an older build restored this request without removing it.
  await tx.deletedRequest.upsert({ where: { id: row.id }, create: { id: row.id, ...data }, update: data });
}

/** Remove the record of a request that was just created again. With a deletionId (the Deleted tab)
 *  exactly that deletion must still be on record, else RecordGone rolls the restore back. */
export async function consumeDeletion(tx: Tx, id: string, deletionId: string | null): Promise<void> {
  const { count } = await tx.deletedRequest.deleteMany({ where: deletionId === null ? { id } : { id, deletionId } });
  if (deletionId !== null && count !== 1) throw new RecordGone();
}
