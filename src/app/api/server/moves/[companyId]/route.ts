import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { unfreezeCompany } from "@/lib/directory/company-moves";
import { readSmallJson } from "@/app/api/backup/http";
import { moveRefusal, seenAt, MAX_BODY } from "../shared";

// Card #613 slice 3a: unfreeze a company (server administrators only). The body names the move's updatedAt as the
// page saw it: a move changed since is refused (409), one that is gone is not found (404), and a switched company
// must have its switch undone first (409).
type Ctx = { params: Promise<{ companyId: string }> };

async function handleDELETE(req: Request, { params }: Ctx) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await readSmallJson(req, MAX_BODY);
  if (body instanceof NextResponse) return body;
  const { companyId } = await params;
  const when = seenAt(body.updatedAt);
  if (!when || !companyId || companyId.length > 64) return NextResponse.json({ error: "Reload the page and try again." }, { status: 400 });
  try {
    await unfreezeCompany(r.actor, { companyId, updatedAt: when });
    return NextResponse.json({ ok: true });
  } catch (e) {
    return moveRefusal(e);
  }
}

export const DELETE = dirRoute(handleDELETE);
