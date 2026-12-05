import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { restoreCompany, deleteRefusalStatus } from "@/lib/directory/delete";

// Card #719: a server administrator restores a deleted company and the schedules deleted with it (not
// one deleted on its own before: that one stays on the Deleted list).

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { companyId?: unknown } | null;
  const companyId = typeof body?.companyId === "string" ? body.companyId : "";
  if (!companyId) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
  try {
    await restoreCompany(r.actor, { companyId });
    return NextResponse.json({ ok: true });
  } catch (e) {
    const status = deleteRefusalStatus(e);
    if (status !== null) return NextResponse.json({ error: (e as Error).message }, { status });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
