import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { eraseSchedule, eraseRefusalStatus } from "@/lib/directory/erase";

// Card #719 slice 2b: a server administrator erases a deleted schedule for good (from the Deleted list),
// with its name typed exactly. Its data is dropped; its addresses stay reserved. The work rechecks
// everything under its locks.

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { scheduleId?: unknown; confirmName?: unknown } | null;
  const scheduleId = typeof body?.scheduleId === "string" ? body.scheduleId : "";
  if (!scheduleId) return NextResponse.json({ error: "Choose a schedule." }, { status: 400 });
  try {
    await eraseSchedule(r.actor, { scheduleId, confirmName: body?.confirmName });
    return NextResponse.json({ ok: true });
  } catch (e) {
    const status = eraseRefusalStatus(e);
    if (status !== null) return NextResponse.json({ error: (e as Error).message }, { status });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
