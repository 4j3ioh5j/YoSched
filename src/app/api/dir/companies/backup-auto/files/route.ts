import { NextResponse } from "next/server";
import { dirRoute } from "@/lib/write-gate";
import { companySavedBackups } from "@/lib/backup/saved-files";
import { companyKeyCaller } from "../../backup-key/who";

// Card #796 S4b: the files in a company's own automatic backup folder, newest first, for its administrators and
// the server administrators while the company is in use (the company page). Who may is decided before the folder
// is read.

async function handleGET(req: Request) {
  const companyId = new URL(req.url).searchParams.get("companyId") ?? "";
  const who = await companyKeyCaller(companyId);
  if (who.error) return who.error;
  return NextResponse.json({ files: await companySavedBackups(companyId) }, { headers: { "cache-control": "no-store" } });
}

export const GET = dirRoute(handleGET);
