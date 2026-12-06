import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { eraseCompany, eraseRefusalStatus } from "@/lib/directory/erase";

// Card #719 slice 2b: a server administrator erases a deleted company for good, with every schedule of it,
// its name typed exactly. Its addresses (and its schedules') stay reserved. A run that stops part way
// answers 503 with how many schedules are erased; erasing again finishes it.

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { companyId?: unknown; confirmName?: unknown } | null;
  const companyId = typeof body?.companyId === "string" ? body.companyId : "";
  if (!companyId) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
  try {
    await eraseCompany(r.actor, { companyId, confirmName: body?.confirmName });
    return NextResponse.json({ ok: true });
  } catch (e) {
    const status = eraseRefusalStatus(e);
    if (status !== null) return NextResponse.json({ error: (e as Error).message }, { status });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
