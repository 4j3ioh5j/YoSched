import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { openSavedBackup, SavedBackupsError } from "@/lib/backup/saved-files";

// Card #727: a server administrator downloads one saved backup file of a deleted or erased schedule.
// The name must be one the schedule's folder lists (never a path); the file streams as it is on disk.

const NO_STORE = { "cache-control": "no-store" };
const asciiName = (name: string) => name.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");

async function handleGET(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const q = new URL(req.url).searchParams;
  const scheduleId = q.get("scheduleId") ?? "";
  const name = q.get("name") ?? "";
  if (!scheduleId || !name) return NextResponse.json({ error: "Choose a backup file." }, { status: 400, headers: NO_STORE });
  try {
    const f = await openSavedBackup(scheduleId, name);
    return new Response(f.stream, {
      status: 200,
      headers: {
        ...NO_STORE,
        "content-type": "application/octet-stream",
        "content-length": String(f.bytes),
        "content-disposition": `attachment; filename="${asciiName(f.name)}"; filename*=UTF-8''${encodeURIComponent(f.name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)}`,
        "x-content-type-options": "nosniff",
      },
    });
  } catch (e) {
    if (e instanceof SavedBackupsError) return NextResponse.json({ error: e.message }, { status: e.status, headers: NO_STORE });
    throw e;
  }
}

export const GET = dirRoute(handleGET);
