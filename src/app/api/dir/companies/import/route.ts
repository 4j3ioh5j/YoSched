import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { dirPrisma } from "@/lib/directory/client";
import { checkCompanyInput, CompanySlugTakenError } from "@/lib/directory/company-admin";
import { importCompanyPackage, ImportLoginTakenError, NotServerAdminError } from "@/lib/directory/company-package";
import { readUpload, refusal } from "@/app/api/backup/http";

// Card #612 S5b: make a NEW company from a company package another server exported: every schedule, and the
// company administrators matched here. Server administrators only, decided before the upload is read.
// Card #753 D1: "moving the company in": people with no login here are re-added from a Server Admin's file.

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const up = await readUpload(req);
  if (up instanceof NextResponse) return up;
  const input = checkCompanyInput({ name: up.form.get("name") ?? undefined, slug: up.form.get("slug") ?? undefined });
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: 400 });
  const me = await dirPrisma().login.findUnique({ where: { id: r.actor.loginId }, select: { name: true } });
  try {
    const made = await importCompanyPackage({ bytes: up.bytes, passphrase: up.passphrase, ...input,
      withAccess: up.form.get("withAccess") === "true", importer: { loginId: r.actor.loginId, name: me?.name ?? "Administrator" } });
    return NextResponse.json({
      companyId: made.companyId, slug: made.slug,
      schedules: made.schedules.map((s) => ({ slug: s.slug, address: `${made.slug}/${s.slug}` })),
      notLinked: made.notLinked, adminsNotLinked: made.adminsNotLinked, reAdded: made.reAdded,
    }, { status: 201 });
  } catch (e) {
    if (e instanceof CompanySlugTakenError || e instanceof ImportLoginTakenError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof NotServerAdminError) return NextResponse.json({ error: e.message }, { status: 403 });
    return refusal(e);
  }
}

export const POST = dirRoute(handlePOST);
