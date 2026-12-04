import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { createCompany, checkCompanyInput, CompanySlugTakenError } from "@/lib/directory/company-admin";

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

export const POST = dirRoute(handlePOST);
