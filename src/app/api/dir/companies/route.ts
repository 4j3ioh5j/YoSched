import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { createCompany, checkCompanyInput, CompanyInputError, CompanySlugTakenError } from "@/lib/directory/company-admin";
import { renameCompany } from "@/lib/directory/rename";
import { deleteCompany, deleteRefusalStatus } from "@/lib/directory/delete";
import { CompanyDeletedError } from "@/lib/directory/deleted-errors";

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
    if (e instanceof CompanyDeletedError) return NextResponse.json({ error: e.message }, { status: 410 }); // card #719
    throw e;
  }
}

/** Card #719: a server administrator deletes a company and every schedule of it not deleted yet (hidden,
 *  kept whole; the company's restore brings them back), with the company's name typed exactly. The
 *  company of the first schedule can never be deleted. */
async function handleDELETE(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { companyId?: unknown; confirmName?: unknown } | null;
  const companyId = typeof body?.companyId === "string" ? body.companyId : "";
  if (!companyId) return NextResponse.json({ error: "Choose a company." }, { status: 400 });
  try {
    await deleteCompany(r.actor, { companyId, confirmName: body?.confirmName });
    return NextResponse.json({ ok: true });
  } catch (e) {
    const status = deleteRefusalStatus(e);
    if (status !== null) return NextResponse.json({ error: (e as Error).message }, { status });
    throw e;
  }
}

export const POST = dirRoute(handlePOST);
export const PATCH = dirRoute(handlePATCH);
export const DELETE = dirRoute(handleDELETE);
