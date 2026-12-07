import { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { getSession } from "@/lib/auth-guard";
import { sendConfirmationEmail } from "@/lib/request-confirmation-email";
import { buildSelfRequestInput, canWithdrawOwnRequest, validateOffStrategyOrder } from "@/lib/schedule-requests";
import { NextRequest, NextResponse } from "next/server";
import type { ScheduleRequest } from "@/generated/prisma/client";
import { gated } from "@/lib/write-gate";

// Staff self-service requests. Every handler forces the row to the caller's
// linked staff — a staff can only see and act on their OWN requests.

function serialize(r: ScheduleRequest) {
  return {
    id: r.id,
    staffId: r.staffId,
    startDate: r.startDate.toISOString().split("T")[0],
    endDate: r.endDate.toISOString().split("T")[0],
    kind: r.kind,
    shiftTypeIds: r.shiftTypeIds,
    leaveShiftTypeId: r.leaveShiftTypeId,
    strength: r.strength,
    status: r.status,
    source: r.source,
    offStrategyOrder: r.offStrategyOrder,
    receivedAt: r.receivedAt.toISOString(),
    approvedAt: r.approvedAt ? r.approvedAt.toISOString() : null,
    notes: r.notes,
  };
}

function toDate(s: string): Date {
  return new Date(s + "T00:00:00Z");
}

// 403 when the login has requests:self but isn't linked to a staff yet.
function notLinked() {
  return NextResponse.json({ error: "Your login isn't linked to a staff yet — ask an administrator." }, { status: 403 });
}

// GET — the caller's own requests (every status), newest first.
async function handleGET() {
  const result = await getSession("requests:self");
  if (result.error) return result.error;
  if (!result.staffId) return notLinked();

  const requests = await prisma.scheduleRequest.findMany({
    where: { staffId: result.staffId },
    orderBy: { receivedAt: "desc" },
  });
  return NextResponse.json(requests.map(serialize));
}

// POST — create a request for yourself (forced source=staff, status pending).
async function handlePOST(req: NextRequest) {
  const result = await getSession("requests:self");
  if (result.error) return result.error;
  if (!result.staffId) return notLinked();

  const body = await req.json();
  const parsed = buildSelfRequestInput(body, result.staffId);
  if ("error" in parsed) {
    return NextResponse.json({ error: parsed.error }, { status: 400 });
  }
  const v = parsed.value;

  // Day-off fulfillment order: validate LEAVE:<id> tokens against the currently
  // eligible leave shift types (Codex #1180), then snapshot the resolved order on
  // the request so later default changes never reinterpret it.
  const leaveShiftIds = new Set(
    (await prisma.shiftType.findMany({ where: { isLeave: true, isOffShift: false }, select: { id: true } })).map((s) => s.id)
  );
  const order = validateOffStrategyOrder((body as { offStrategyOrder?: unknown })?.offStrategyOrder, leaveShiftIds);
  if ("error" in order) {
    return NextResponse.json({ error: order.error }, { status: 400 });
  }

  const created = await prisma.scheduleRequest.create({
    data: {
      staffId: v.staffId,
      startDate: toDate(v.startDate),
      endDate: toDate(v.endDate),
      kind: v.kind,
      shiftTypeIds: v.shiftTypeIds,
      leaveShiftTypeId: v.leaveShiftTypeId,
      strength: v.strength,
      source: v.source,
      notes: v.notes,
      offStrategyOrder: order.value,
    },
  });

  // Confirmation email — best-effort; a send failure never fails the submission.
  // Log only a sanitized shape (id + SMTP error code), never the raw error which
  // can echo recipient/account details.
  await sendConfirmationEmail(created, result.userId).catch((e) =>
    console.error("Confirmation email failed", { requestId: created.id, code: (e as { code?: string })?.code ?? "unknown" })
  );

  return NextResponse.json(serialize(created), { status: 201 });
}

// DELETE — withdraw one of your own still-pending requests (kept as an audit row).
async function handleDELETE(req: NextRequest) {
  const result = await getSession("requests:self");
  if (result.error) return result.error;
  if (!result.staffId) return notLinked();

  const { id } = await req.json();
  if (!id || typeof id !== "string") {
    return NextResponse.json({ error: "Missing request id" }, { status: 400 });
  }

  const existing = await prisma.scheduleRequest.findUnique({
    where: { id },
    select: { staffId: true, status: true },
  });
  if (!canWithdrawOwnRequest(existing, result.staffId)) {
    return NextResponse.json({ error: "You can only withdraw your own pending requests" }, { status: 403 });
  }

  const updated = await prisma.scheduleRequest.update({
    where: { id },
    data: { status: "withdrawn", approvalRipple: Prisma.DbNull }, // card #70
  });
  return NextResponse.json(serialize(updated));
}

export const GET = gated(handleGET);
export const POST = gated(handlePOST);
export const DELETE = gated(handleDELETE);
