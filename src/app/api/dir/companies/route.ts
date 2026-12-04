import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { createCompany, checkCompanyInput, CompanyInputError, CompanySlugTakenError } from "@/lib/directory/company-admin";
import { renameCompany } from "@/lib/directory/rename";

// Card #612 S4: a server administrator makes a company (its address is the first part of its
// schedules' addresses).

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { name?: unknown; slug?: unknown } | null;
  const input = checkCompanyInput(body ?? {});
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: 400 });
  try {
    const c = await createCompany(r.actor, input);
    return NextResponse.json(c, { status: 201 });
  } catch (e) {
    if (e instanceof CompanySlugTakenError) return NextResponse.json({ error: e.message }, { status: 409 });
    throw e;
  }
}

/** Card #683: a server administrator renames a company, optionally with a new address. The old
 *  address stays reserved for it and forwards. */
async function handlePATCH(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { companyId?: unknown; name?: unknown; slug?: unknown } | null;
  const companyId = typeof body?.companyId === "string" ? body.companyId : "";
  if (!companyId) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
  const input = checkCompanyInput(body ?? {});
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: 400 });
  try {
    return NextResponse.json(await renameCompany(r.actor, { companyId, ...input }));
  } catch (e) {
    if (e instanceof CompanySlugTakenError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof CompanyInputError) return NextResponse.json({ error: e.message }, { status: 400 });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
export const PATCH = dirRoute(handlePATCH);
