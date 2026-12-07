import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirPrisma } from "@/lib/directory/client";
import { canManageCompany } from "@/lib/directory/company-admin";
import { COMPANY_DELETED } from "@/lib/directory/deleted-errors";
import { CompanyKeyError } from "@/lib/backup/company-key";
import { refusal } from "@/app/api/backup/http";
import type { ActorClaims } from "@/lib/directory/dir-write";

// Card #796 S3: who may read or change a company's backup key: its administrators and the server
// administrators, while the company is in use. Decided before any body is read; the service decides again
// inside its transaction.

export async function companyKeyCaller(companyId: string): Promise<{ error: Response } | { error: null; actor: ActorClaims; isServerAdmin: boolean }> {
  const r = await getDirectorySession();
  if (r.error) return { error: r.error };
  const c = companyId ? await dirPrisma().company.findUnique({ where: { id: companyId }, select: { status: true, deletedAt: true } }) : null;
  if (!c || c.status !== "active") return { error: NextResponse.json({ error: "Choose a company." }, { status: 400 }) };
  if (c.deletedAt) return { error: NextResponse.json({ error: COMPANY_DELETED }, { status: 410 }) }; // nobody manages it
  if (!(await canManageCompany(r.actor.loginId, companyId))) return { error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  return { error: null, actor: r.actor, isServerAdmin: r.isServerAdmin === true };
}

/** Card #796 S4: a change names its company in the address (?companyId=). A page opened before that sends it in
 *  the body only: it is told to reload (nothing is read). */
export function companyFromQuery(req: Request): { error: Response; companyId?: never } | { error: null; companyId: string } {
  const companyId = new URL(req.url).searchParams.get("companyId");
  if (companyId === null) return { error: NextResponse.json({ error: "This page is out of date. Reload the page." }, { status: 409 }) };
  return { error: null, companyId };
}

export function companyKeyRefusal(e: unknown): Response {
  if (e instanceof CompanyKeyError) return NextResponse.json({ error: e.message }, { status: e.status });
  return refusal(e);
}
