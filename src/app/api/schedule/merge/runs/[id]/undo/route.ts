import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { mergeAccess } from "@/lib/merge-access";
import { undoMerge } from "@/lib/merge-undo";
import { syncRequestApprovalsAfterCommit, visibleRequestChanges } from "@/lib/request-sync";

// Card #611 slice 5: Undo one merge (see src/lib/merge-undo.ts). Request approvals are synced
// after the commit, as every assignment writer does.

type Ctx = { params: Promise<{ id: string }> };

async function handlePOST(_req: NextRequest, { params }: Ctx) {
  const a = await mergeAccess();
  if (!a.ok) return a.response;
  const { id } = await params;
  const r = await undoMerge(id, { id: a.userId }, a.settings);
  if (!r.ok) return NextResponse.json({ error: r.error }, { status: r.status });
  const changes = r.restored.length ? await syncRequestApprovalsAfterCommit("merge-undo", r.restored, a.userId) : [];
  return NextResponse.json({
    state: r.state, restored: r.restored.length, leftAlone: r.leftAlone, warnings: r.warnings, agreedLeftAlone: r.agreedLeftAlone,
    pendingRestored: r.pendingRestored, pendingLeftAlone: r.pendingLeftAlone,
    requestChanges: visibleRequestChanges(changes, { permissions: a.permissions, staffId: a.staffId }),
  });
}

export const POST = gated(handlePOST);
