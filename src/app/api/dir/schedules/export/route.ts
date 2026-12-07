import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { dirPrisma } from "@/lib/directory/client";
import { canManageCompany } from "@/lib/directory/company-admin";
import { CopyNotAllowedError, CopySourceVersionError } from "@/lib/directory/copy-schedule";
import { exportPackage, PackageSourceError } from "@/lib/directory/schedule-package";
import { MIN_PASSPHRASE } from "@/lib/backup/format";
import { refusal } from "@/app/api/backup/http";
import { markSchedulesBackedUp } from "@/lib/backup/backup-marks";
import { SCHEDULE_DELETED, ScheduleDeletedError } from "@/lib/directory/deleted-errors";

// Card #612 S5a: download one schedule as a package, to import it on another server. Someone who manages
// the schedule's company (a server administrator, or an administrator of that company) AND can back the
// schedule up, the rule Copy uses.

async function handlePOST(req: Request) {
  const r = await getDirectorySession();
  if (r.error) return r.error;
  const body = await req.json().catch(() => null) as { scheduleId?: unknown; passphrase?: unknown } | null;
  const scheduleId = typeof body?.scheduleId === "string" ? body.scheduleId : "";
  const s = scheduleId ? await dirPrisma().schedule.findUnique({ where: { id: scheduleId }, select: { companyId: true, status: true, deletedAt: true, company: { select: { deletedAt: true } } } }) : null;
  if (!s || s.status !== "ready") return NextResponse.json({ error: "Choose a schedule to export." }, { status: 400 });
  if (s.deletedAt || s.company?.deletedAt) return NextResponse.json({ error: SCHEDULE_DELETED }, { status: 410 }); // card #719
  if (!(await canManageCompany(r.actor.loginId, s.companyId))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const passphrase = typeof body?.passphrase === "string" ? body.passphrase : "";
  if (passphrase.length < MIN_PASSPHRASE) return NextResponse.json({ error: `The passphrase must be at least ${MIN_PASSPHRASE} characters` }, { status: 400 });
  try {
    const startedAt = new Date(); // card #795: before the snapshot, so the mark is never later than the data
    const { bytes, fileName } = await exportPackage({ scheduleId, actorLoginId: r.actor.loginId, passphrase });
    await markSchedulesBackedUp([{ scheduleId, at: startedAt }]); // card #795: best effort, never throws
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: { "content-type": "application/octet-stream", "content-disposition": `attachment; filename="${fileName}"`, "cache-control": "no-store" },
    });
  } catch (e) {
    if (e instanceof CopyNotAllowedError) return NextResponse.json({ error: "You can export a schedule only when you can back it up." }, { status: 403 });
    if (e instanceof CopySourceVersionError) return NextResponse.json({ error: e.message }, { status: 503 });
    if (e instanceof PackageSourceError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof ScheduleDeletedError) return NextResponse.json({ error: e.message }, { status: 410 }); // card #719
    return refusal(e);
  }
}

export const POST = dirRoute(handlePOST);
