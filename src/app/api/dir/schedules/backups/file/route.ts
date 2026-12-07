import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { openSavedBackup, savedFileDownload, SavedBackupsError } from "@/lib/backup/saved-files";

// Card #727: a server administrator downloads one saved backup file of a deleted or erased schedule.
// The name must be one the schedule's folder lists (never a path); the file streams as it is on disk.

const NO_STORE = { "cache-control": "no-store" };

async function handleGET(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const q = new URL(req.url).searchParams;
  const scheduleId = q.get("scheduleId") ?? "";
  const name = q.get("name") ?? "";
  if (!scheduleId || !name) return NextResponse.json({ error: "Choose a backup file." }, { status: 400, headers: NO_STORE });
  try {
    return savedFileDownload(await openSavedBackup(scheduleId, name));
  } catch (e) {
    if (e instanceof SavedBackupsError) return NextResponse.json({ error: e.message }, { status: e.status, headers: NO_STORE });
    throw e;
  }
}

export const GET = dirRoute(handleGET);
