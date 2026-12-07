import { NextResponse } from "next/server";
import { exclusiveRoute } from "@/lib/write-gate";
import { checkServerFile } from "@/lib/backup/server-restore";
import { choicesField, idField, serverRestoreRefusal, serverUpload } from "@/lib/backup/server-restore-http";

// Card #753 E1: check a server file (or a logins file) on Admin › Server, changing nothing: what it holds and
// where each company and schedule of it stands here; with companyId, what restoring that company would do.
// Not a directory route: a company check reads every schedule's tables in their own transactions.
async function handlePOST(req: Request) {
  const up = await serverUpload(req);
  if (up instanceof NextResponse) return up;
  const choices = choicesField(up.form);
  if (choices === null) return NextResponse.json({ error: "The choices for erased schedules are not readable. Reload the page." }, { status: 400 });
  try {
    return NextResponse.json(await checkServerFile({ bytes: up.bytes, passphrase: up.passphrase, keyFile: up.keyFile, actor: up.actor, companyId: idField(up.form, "companyId") ?? undefined, choices }));
  } catch (e) {
    return serverRestoreRefusal(e);
  }
}

export const POST = exclusiveRoute(handlePOST);
