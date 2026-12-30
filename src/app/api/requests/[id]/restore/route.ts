import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth-guard";
import { syncRequestApprovals, syncRequestApprovalsAfterCommit } from "@/lib/request-sync";
import { affectedWindow, uniqueCells, visibleWarnings } from "@/lib/request-affected-window";
import { resolveApproval, ApprovalRetry } from "@/lib/request-approval-resolve";
import { busyResponse, isTxTimeout } from "@/lib/day-cap-db";
import { resolveRequestPlacement, eachDateInclusive, validateRestoreInput, type RequestKind, type RequestStrength } from "@/lib/schedule-requests";
import { Prisma } from "@/generated/prisma/client";
import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { consumeDeletion, RecordGone } from "@/lib/deleted-requests";
import { dateInZone, isArchivedDay, parseArchiveDays } from "@/lib/request-lines";

type Ctx = { params: Promise<{ id: string }> };

const at = (date: string) => new Date(date + "T00:00:00Z");
const refuse = (error: string) => NextResponse.json({ error }, { status: 409 });
const CHANGED = "This request has changed since. Reload to see the current list.";
const FINISHED_MONTH = "Restored as pending: approving it would change a finished month.";

/** Card #1308: the approval would write a day whose month is archived. Thrown inside the approval's
 *  transaction, so every write it made is rolled back. */
class ArchivedWrite extends Error {}

/** Card #1308: a Restore from the Deleted tab. The request comes from the server's own record of that
 *  deletion; the client only names it. */
async function readDeletion(id: string, deletionId: string) {
  const [record, prefs] = await Promise.all([
    prisma.deletedRequest.findFirst({ where: { id, deletionId } }),
    prisma.schedulingPreferences.findFirst(),
  ]);
  if (!record) return { refusal: refuse(CHANGED) };
  const today = dateInZone(new Date(), prefs?.timeZone);
  const wait = parseArchiveDays(prefs?.requestArchiveDays);
  const archived = (date: string) => isArchivedDay(date, today, wait);
  const day = (d: Date) => d.toISOString().slice(0, 10);
  if (archived(day(record.endDate))) return { refusal: refuse("This request is for a finished month, so it can't be restored.") };
  const named = record.kind === "LEAVE" ? [record.leaveShiftTypeId] : record.shiftTypeIds;
  const known = new Set((await prisma.shiftType.findMany({ where: { id: { in: named.filter((x): x is string => !!x) } }, select: { id: true } })).map((s) => s.id));
  if (named.some((x) => !x || !known.has(x))) return { refusal: refuse("A shift this request asked for no longer exists, so it can't be restored.") };
  const body = {
    staffId: record.staffId, startDate: day(record.startDate), endDate: day(record.endDate), kind: record.kind,
    shiftTypeIds: record.shiftTypeIds, leaveShiftTypeId: record.leaveShiftTypeId, offStrategyOrder: record.offStrategyOrder,
    strength: record.strength, status: record.status, autoApproved: record.autoApproved, source: record.source, notes: record.notes,
    receivedAt: record.receivedAt.toISOString(), approvedAt: record.approvedAt?.toISOString() ?? null, approvedBy: record.approvedBy,
  };
  return { body, archived, createdAt: record.createdAt };
}

// PUT — recreate a request VERBATIM under its original id (undo of a delete, or
// redo of a create). Keeping the id stable is what stops other undo-stack
// entries that reference this request from going stale. Requires schedule:edit.
//
// The row is recreated with its full lifecycle state (status / approval stamp),
// and if it was approved and resolves to a single shift, that shift is re-placed
// through the SAME resolve as PATCH approve (card #67): the grid is re-arranged
// legally or the request comes back PENDING and flagged with the reason, never as
// an approved row whose shift isn't actually placed.
async function handlePUT(req: NextRequest, { params }: Ctx) {
  const result = await getSession("schedule:edit");
  if (result.error) return result.error;
  const { id: routeId } = await params;
  const viewer = { permissions: result.permissions!, staffId: result.staffId ?? null };

  const sent = await req.json();
  const deletionId = typeof sent?.fromDeleted === "string" ? sent.fromDeleted : null;
  const deletion = deletionId === null ? null : await readDeletion(routeId, deletionId);
  if (deletion?.refusal) return deletion.refusal;
  const parsed = validateRestoreInput({ ...(deletion ? deletion.body : sent), id: routeId });
  if ("error" in parsed) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const v = parsed.value;

  // Idempotent: if the id is somehow already present (double-undo / race), don't
  // duplicate — just report it back.
  const already = await prisma.scheduleRequest.findUnique({ where: { id: v.id } });
  if (already) {
    if (deletion) return refuse(CHANGED);
    return NextResponse.json({ id: already.id, status: already.status }, { status: 200 });
  }

  const offId = (await prisma.shiftType.findFirst({ where: { isOffShift: true }, select: { id: true } }))?.id ?? null;
  const placement = resolveRequestPlacement(
    { kind: v.kind as RequestKind, shiftTypeIds: v.shiftTypeIds, leaveShiftTypeId: v.leaveShiftTypeId },
    offId
  );
  const cells = eachDateInclusive(v.startDate, v.endDate).map((date) => ({ staffId: v.staffId, date }));

  const rowData = (approved: boolean): Prisma.ScheduleRequestUncheckedCreateInput => ({
    id: v.id,
    staffId: v.staffId,
    startDate: at(v.startDate),
    endDate: at(v.endDate),
    kind: v.kind,
    shiftTypeIds: v.shiftTypeIds,
    leaveShiftTypeId: v.leaveShiftTypeId,
    strength: v.strength,
    source: v.source,
    notes: v.notes,
    offStrategyOrder: v.offStrategyOrder,
    status: approved ? "approved" : v.status === "approved" ? "pending" : v.status,
    // Mirror PATCH's invariant: an approved single-shift request is auto
    // (revertible when the shift is removed); approved-with-no-placement is sticky.
    // Card #1308: from the Deleted tab, an automatic approval stays one, so the sync below can take it back.
    autoApproved: approved && (placement != null || (deletion !== null && v.autoApproved)),
    ...(approved ? { approvedAt: v.approvedAt ? new Date(v.approvedAt) : new Date(), approvedBy: v.approvedBy ?? result.userId } : {}),
    ...(v.receivedAt ? { receivedAt: new Date(v.receivedAt) } : {}),
    ...(deletion?.createdAt ? { createdAt: deletion.createdAt } : {}),
  });
  // Card #1308: the request comes back and its deletion record goes, in one transaction.
  const recreate = async (tx: Prisma.TransactionClient, data: Prisma.ScheduleRequestUncheckedCreateInput) => {
    const row = await tx.scheduleRequest.create({ data });
    await consumeDeletion(tx, v.id, deletionId);
    return row;
  };
  // Restored by someone else in the meantime: the id is taken, or the record is gone.
  const beaten = (e: unknown) => deletion !== null && (e instanceof RecordGone || (e as { code?: unknown } | null)?.code === "P2002");

  if (v.status === "approved" && placement) {
    let resolved;
    try {
      resolved = await resolveApproval(
        {
          id: v.id,
          staffId: v.staffId,
          kind: v.kind as RequestKind,
          shiftTypeIds: v.shiftTypeIds,
          leaveShiftTypeId: v.leaveShiftTypeId,
          startDate: v.startDate,
          endDate: v.endDate,
          strength: v.strength as RequestStrength,
          offStrategyOrder: v.offStrategyOrder,
        },
        placement,
        result.userId,
        (tx, outcome, ripple) => {
          if (!outcome.ok) return recreate(tx, { ...rowData(false), flaggedAt: new Date(), flaggedReason: outcome.reason });
          const archived = deletion?.archived;
          if (archived && outcome.writes.some((w) => archived(w.date))) throw new ArchivedWrite();
          return recreate(tx, { ...rowData(true), approvalRipple: ripple ?? Prisma.DbNull });
        },
      );
    } catch (e) {
      // Waited too long on another writer of those days (or the rule windows changed
      // under us): nothing placed, nothing recreated yet — the client retries the undo.
      if (isTxTimeout(e) || e instanceof ApprovalRetry) return busyResponse();
      if (beaten(e)) return refuse(CHANGED);
      if (!(e instanceof ArchivedWrite)) throw e;
      try {
        const row = await prisma.$transaction((tx) => recreate(tx, { ...rowData(false), flaggedAt: new Date(), flaggedReason: FINISHED_MONTH }));
        return NextResponse.json({ id: row.id, status: row.status, flagged: true, flaggedReason: FINISHED_MONTH, affected: await affectedWindow(cells, viewer) }, { status: 201 });
      } catch (e2) {
        if (beaten(e2)) return refuse(CHANGED);
        throw e2;
      }
    }
    const { outcome, result: created } = resolved;
    if (!outcome.ok) {
      return NextResponse.json(
        { id: created.id, status: created.status, flagged: true, flaggedReason: outcome.reason, affected: await affectedWindow(cells, viewer) },
        { status: 201 },
      );
    }
    const touched = uniqueCells([...cells, ...outcome.writes.map((w) => ({ staffId: w.staffId, date: w.date }))]);
    // Reconcile any neighbour requests the re-placement satisfies; never re-derive this one.
    await syncRequestApprovalsAfterCommit("PUT /api/requests/[id]/restore", touched, result.userId, { excludeRequestId: v.id });
    return NextResponse.json(
      { id: created.id, status: created.status, affected: await affectedWindow(touched, viewer), ripple: outcome.writes, warnings: visibleWarnings(outcome.warnings, viewer) },
      { status: 201 },
    );
  }

  let created;
  try {
    created = await prisma.$transaction((tx) => recreate(tx, rowData(v.status === "approved")));
  } catch (e) {
    if (beaten(e)) return refuse(CHANGED);
    throw e;
  }
  let status = created.status;
  if (created.status === "approved" && created.autoApproved) {
    // Card #1308: the schedule itself approved it ("not CALL"): it stays approved only while the
    // schedule still honors it. Every other approval here is a person's decision and is left alone.
    const changes = await syncRequestApprovalsAfterCommit("PUT /api/requests/[id]/restore", cells, result.userId);
    status = changes.find((c) => c.id === v.id)?.status ?? status;
  } else if (v.status === "approved") await syncRequestApprovals(cells, result.userId, { excludeRequestId: v.id });
  return NextResponse.json({ id: created.id, status, affected: await affectedWindow(cells, viewer) }, { status: 201 });
}

export const PUT = gated(handlePUT);
