import { NextResponse } from "next/server";
import { dirRoute } from "@/lib/write-gate";
import { dirPrisma } from "@/lib/directory/client";
import { NotCompanyAdminError } from "@/lib/directory/company-admin";
import { SlugTakenError } from "@/lib/directory/provision";
import { importPackage } from "@/lib/directory/schedule-package";
import { importTarget } from "@/lib/directory/import-target";
import { checkScheduleInput } from "@/lib/directory/schedule-input";
import { readUpload, refusal } from "@/app/api/backup/http";

// Card #612 S5a: make a new schedule in a company from a schedule package another server exported.
// The company is in the address, so who may import is decided before the upload is read.

async function handlePOST(req: Request) {
  const t = await importTarget(req);
  if (t instanceof NextResponse) return t;
  const up = await readUpload(req);
  if (up instanceof NextResponse) return up;
  const input = checkScheduleInput({ name: up.form.get("name") ?? undefined, slug: up.form.get("slug") ?? undefined });
  if ("error" in input) return NextResponse.json({ error: input.error }, { status: 400 });
  const me = await dirPrisma().login.findUnique({ where: { id: t.loginId }, select: { name: true } });
  try {
    const made = await importPackage({ bytes: up.bytes, passphrase: up.passphrase, companyId: t.company.id, ...input,
      withAccess: up.form.get("withAccess") === "true", creator: { loginId: t.loginId, name: me?.name ?? "Administrator" } });
    return NextResponse.json({ id: made.id, address: `${t.company.slug}/${input.slug}`, notLinked: made.notLinked }, { status: 201 });
  } catch (e) {
    if (e instanceof SlugTakenError) return NextResponse.json({ error: e.message }, { status: 409 });
    if (e instanceof NotCompanyAdminError) return NextResponse.json({ error: e.message }, { status: 403 });
    return refusal(e);
  }
}

export const POST = dirRoute(handlePOST);
