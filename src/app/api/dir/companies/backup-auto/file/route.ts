import { NextResponse } from "next/server";
import { dirRoute } from "@/lib/write-gate";
import { openCompanySavedBackup, savedFileDownload, SavedBackupsError } from "@/lib/backup/saved-files";
import { companyKeyCaller } from "../../backup-key/who";

// Card #796 S4b: one file of a company's own automatic backup folder, as it is on disk (locked to the server's key,
// and the company's own when it had one), for its administrators and the server administrators. Who may is decided
// before the folder is read; the name must be one the folder lists (never a path).

const NO_STORE = { "cache-control": "no-store" };

async function handleGET(req: Request) {
  const q = new URL(req.url).searchParams;
  const companyId = q.get("companyId") ?? "";
  const who = await companyKeyCaller(companyId);
  if (who.error) return who.error;
  const name = q.get("name") ?? "";
  if (!name) return NextResponse.json({ error: "Choose a backup file." }, { status: 400, headers: NO_STORE });
  try {
    return savedFileDownload(await openCompanySavedBackup(companyId, name));
  } catch (e) {
    if (e instanceof SavedBackupsError) return NextResponse.json({ error: e.message }, { status: e.status, headers: NO_STORE });
    throw e;
  }
}

export const GET = dirRoute(handleGET);
