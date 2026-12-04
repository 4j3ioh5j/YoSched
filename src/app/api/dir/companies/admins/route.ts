import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { addCompanyAdmin, removeCompanyAdmin, CompanyInputError, UnknownLoginError } from "@/lib/directory/company-admin";

// Card #612 S4: a server administrator adds (by the email of an existing login) or removes a
// company administrator.

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { companyId?: unknown; email?: unknown; loginId?: unknown; action?: unknown } | null;
  const companyId = typeof body?.companyId === "string" ? body.companyId : "";
  if (!companyId) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
  try {
    if (body?.action === "remove") {
      const loginId = typeof body?.loginId === "string" ? body.loginId : "";
      if (!loginId) return NextResponse.json({ error: "Choose an administrator." }, { status: 400 });
      return NextResponse.json({ ok: await removeCompanyAdmin(r.actor, companyId, loginId) });
    }
    const email = typeof body?.email === "string" ? body.email.trim() : ""; // as sign-in matches it: never lowercased (S4 r1)
    if (!email) return NextResponse.json({ error: "Enter the email of an existing login." }, { status: 400 });
    return NextResponse.json({ ok: true, ...(await addCompanyAdmin(r.actor, companyId, email)) });
  } catch (e) {
    if (e instanceof UnknownLoginError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof CompanyInputError) return NextResponse.json({ error: e.message }, { status: 400 });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
