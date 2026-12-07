import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { dirPrisma } from "@/lib/directory/client";
import { canManageCompany } from "@/lib/directory/company-admin";
import { CompanyExportError, exportCompanyPackage } from "@/lib/directory/company-package";
import { MIN_PASSPHRASE } from "@/lib/backup/format";
import { refusal } from "@/app/api/backup/http";
import { markSchedulesBackedUp } from "@/lib/backup/backup-marks";
import { COMPANY_DELETED } from "@/lib/directory/deleted-errors";

// Card #612 S5b: download a whole company (every schedule and its administrators) as one package, to import
// it on another server. Someone who manages the company AND can back up every one of its schedules.

async function handlePOST(req: Request) {
  const r = await getDirectorySession();
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { companyId?: unknown; passphrase?: unknown } | null;
  const companyId = typeof body?.companyId === "string" ? body.companyId : "";
  const c = companyId ? await dirPrisma().company.findUnique({ where: { id: companyId }, select: { status: true, deletedAt: true } }) : null;
  if (!c || c.status !== "active") return NextResponse.json({ error: "Choose a company to export." }, { status: 400 });
  if (c.deletedAt) return NextResponse.json({ error: COMPANY_DELETED }, { status: 410 }); // card #719 (before the authority: nobody manages it)
  if (!(await canManageCompany(r.actor.loginId, companyId))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const passphrase = typeof body?.passphrase === "string" ? body.passphrase : "";
  if (passphrase.length < MIN_PASSPHRASE) return NextResponse.json({ error: `The passphrase must be at least ${MIN_PASSPHRASE} characters` }, { status: 400 });
  try {
    const { bytes, fileName, startedAt, scheduleIds } = await exportCompanyPackage({ companyId, actorLoginId: r.actor.loginId, passphrase });
    // Card #795: the package holds these schedules' data, so it counts as their backup (best effort, never throws).
    await markSchedulesBackedUp(scheduleIds.map((scheduleId) => ({ scheduleId, at: startedAt })));
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${fileName}"`, "cache-control": "no-store" },
    });
  } catch (e) {
    if (e instanceof CompanyExportError) return NextResponse.json({ error: e.message }, { status: e.status });
    return refusal(e);
  }
}

export const POST = dirRoute(handlePOST);
