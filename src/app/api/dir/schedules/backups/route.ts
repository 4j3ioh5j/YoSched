import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { savedBackupsOf, SavedBackupsError } from "@/lib/backup/saved-files";

// Card #727: a server administrator lists the saved backup files of a deleted or erased schedule
// (the Deleted list on the Admin page and the Erased list on Server maintenance). Never resolves a schedule context: those
// refuse a deleted or erased schedule.

const NO_STORE = { "cache-control": "no-store" };

async function handleGET(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const scheduleId = new URL(req.url).searchParams.get("scheduleId") ?? "";
  if (!scheduleId) return NextResponse.json({ error: "Choose a schedule." }, { status: 400, headers: NO_STORE });
  try {
    return NextResponse.json({ files: await savedBackupsOf(scheduleId) }, { headers: NO_STORE });
  } catch (e) {
    if (e instanceof SavedBackupsError) return NextResponse.json({ error: e.message }, { status: e.status, headers: NO_STORE });
    throw e;
  }
}

export const GET = dirRoute(handleGET);
