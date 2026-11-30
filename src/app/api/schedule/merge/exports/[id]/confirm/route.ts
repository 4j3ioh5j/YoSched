import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { mergeAccess } from "@/lib/merge-access";
import { confirmExport } from "@/lib/merge-confirm";

// Card #611 slice 6b-2b: "Mark as saved to SharePoint" for ONE downloaded merged file (see
// src/lib/merge-confirm.ts). Agreed values only change; the schedule does not.

type Ctx = { params: Promise<{ id: string }> };

async function handlePOST(_req: NextRequest, { params }: Ctx) {
  const a = await mergeAccess();
  if (!a.ok) return a.response;
  const { id } = await params;
  const r = await confirmExport(id, { id: a.userId, name: a.userName });
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  return NextResponse.json({ runId: r.runId, agreed: r.agreed, skipped: r.skipped });
}

export const POST = gated(handlePOST);
