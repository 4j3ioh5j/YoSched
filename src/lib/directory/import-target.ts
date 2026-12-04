import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirPrisma } from "./client";
import { canManageCompany } from "./company-admin";

// Card #612 S5a: who may import a schedule package into a company, decided from the session and the
// address (?companyId=) BEFORE the upload is read.

export async function importTarget(req: Request): Promise<{ loginId: string; company: { id: string; slug: string } } | NextResponse> {
  const r = await getDirectorySession();
  if (r.error) return r.error;
  const companyId = new URL(req.url).searchParams.get("companyId") ?? "";
  const company = companyId ? await dirPrisma().company.findUnique({ where: { id: companyId }, select: { id: true, slug: true } }) : null;
  if (!company || !(await canManageCompany(r.actor.loginId, company.id))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  return { loginId: r.actor.loginId, company };
}
