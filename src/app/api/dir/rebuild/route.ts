import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { readRebuildFile, rebuildFromLoginsBackup } from "@/lib/directory/rebuild";
import { readUpload } from "@/app/api/backup/http";
import { rebuildRefusal } from "./refuse";

// Card #686: a server administrator rebuilds, from a logins backup, the companies and schedules it
// names that this server doesn't have (each schedule empty, ready for its own backup). Who may is
// decided before the upload is read. Schedules a failure left unfinished are listed on the manage
// page with Resume and Discard (./[id]).

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const up = await readUpload(req);
  if (up instanceof NextResponse) return up;
  try {
    const payload = await readRebuildFile(up.bytes, up.passphrase, up.keyFile);
    const result = await rebuildFromLoginsBackup(r.actor, payload);
    console.log(`[schedules] rebuild from a logins backup: ${result.companies} companies, ${result.schedules} schedules recreated; ${result.done.length} ready, ${result.unfinished.length} unfinished, ${result.skipped.length} skipped`);
    return NextResponse.json(result);
  } catch (e) {
    return rebuildRefusal(e);
  }
}

export const POST = dirRoute(handlePOST);
