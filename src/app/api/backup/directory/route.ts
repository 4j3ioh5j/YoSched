import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { createServerBackupFile, ServerBackupChangedError } from "@/lib/backup/server-backup";
import { isServerAdminNow } from "@/lib/directory/delete";
import { MIN_PASSPHRASE } from "@/lib/backup/format";
import { markSchedulesBackedUp } from "@/lib/backup/backup-marks";
import { refusal } from "../http";

// Card #612 S2a r1: download the server's backup, encrypted with the passphrase given. Server administrators
// only (decision #87). Card #753 E1: it is the server file (sign-ins and every company's data in one file,
// src/lib/backup/server-backup.ts); old tabs post the same fields and get it too. The role is read again after
// the file is made, before any byte is sent: someone demoted meanwhile gets a 403 and nothing.
async function handlePOST(req: Request) {
  const { error, isServerAdmin, loginId } = await getDirectorySession();
  if (error) return error;
  if (!isServerAdmin || !loginId) return NextResponse.json({ error: "Only a server administrator can download the server backup" }, { status: 403 });
  const body = (await req.json().catch(() => null)) as { passphrase?: unknown } | null;
  const passphrase = typeof body?.passphrase === "string" ? body.passphrase : "";
  if (passphrase.length < MIN_PASSPHRASE) return NextResponse.json({ error: `The passphrase must be at least ${MIN_PASSPHRASE} characters` }, { status: 400 });
  try {
    const { bytes, createdAt, scheduleIds } = await createServerBackupFile(passphrase);
    if (!(await isServerAdminNow(loginId))) return NextResponse.json({ error: "You are no longer a server administrator." }, { status: 403 });
    // Card #795: the file holds these schedules' data, so it counts as their backup (best effort, never throws).
    await markSchedulesBackedUp(scheduleIds.map((scheduleId) => ({ scheduleId, at: createdAt })));
    const stamp = createdAt.toISOString().slice(0, 16).replace(/[:T]/g, "-");
    return new Response(new Uint8Array(bytes), {
      status: 200,
      headers: {
        "content-type": "application/octet-stream",
        "content-disposition": `attachment; filename="yosched-server-${stamp}.yosched-backup"`,
        "cache-control": "no-store",
      },
    });
  } catch (e) {
    if (e instanceof ServerBackupChangedError) return NextResponse.json({ error: e.message, busy: true }, { status: 503, headers: { "retry-after": "60" } });
    return refusal(e);
  }
}

export const POST = dirRoute(handlePOST);
