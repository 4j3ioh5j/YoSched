import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { restoreSchedule, deleteRefusalStatus } from "@/lib/directory/delete";

// Card #719: a server administrator restores a deleted schedule (from the Deleted list). Refused while its
// company is deleted: restore the company first.

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { scheduleId?: unknown } | null;
  const scheduleId = typeof body?.scheduleId === "string" ? body.scheduleId : "";
  if (!scheduleId) return NextResponse.json({ error: "Choose a schedule." }, { status: 400 });
  try {
    await restoreSchedule(r.actor, { scheduleId });
    return NextResponse.json({ ok: true });
  } catch (e) {
    const status = deleteRefusalStatus(e);
    if (status !== null) return NextResponse.json({ error: (e as Error).message }, { status });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
