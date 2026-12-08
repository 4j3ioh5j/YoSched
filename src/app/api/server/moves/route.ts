import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { freezeCompany } from "@/lib/directory/company-moves";
import { readSmallJson } from "@/app/api/backup/http";
import { moveRefusal, MAX_BODY } from "./shared";

// Card #613 slice 3a: freeze a company for its move to one of the other servers (server administrators only; the
// session is checked before the body is read, and the write rechecks it under its locks). Requests already in
// flight on the company's schedules finish first; a drain past its time answers 503 and writes nothing.
async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await readSmallJson(req, MAX_BODY);
  if (body instanceof NextResponse) return body;
  if (typeof body.companyId !== "string" || typeof body.serverId !== "string") {
    return NextResponse.json({ error: "Choose a company and a server from the list." }, { status: 400 });
  }
  try {
    const m = await freezeCompany(r.actor, { companyId: body.companyId, serverId: body.serverId });
    return NextResponse.json({ frozenAt: m.frozenAt.toISOString(), updatedAt: m.updatedAt.toISOString() }, { status: 201 });
  } catch (e) {
    return moveRefusal(e);
  }
}

export const POST = dirRoute(handlePOST);
