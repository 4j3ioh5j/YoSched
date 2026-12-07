import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { parseAutoSettings } from "@/lib/backup/auto";
import { getServerAutoView, saveServerAutoSettings, setServerAutoEnabled } from "@/lib/backup/server-auto";
import { refusal } from "@/app/api/backup/http";

// Card #753 slice A: the server's automatic backup (Admin › Server), server administrators only. The same
// shape as a schedule's (/api/backup/auto), plus the server's own time zone. Every write passes the
// session's claims down; the directory write rechecks them under its locks (401 / 403).
async function handleGET() {
  const { error } = await getDirectorySession({ serverAdmin: true });
  if (error) return error;
  return NextResponse.json(await getServerAutoView());
}

/** { enabled: boolean } switches on or off; otherwise the time, the zone and how many copies to keep. */
async function handlePUT(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  try {
    if (body && typeof body.enabled === "boolean" && Object.keys(body).length === 1) {
      await setServerAutoEnabled(r.actor, body.enabled);
    } else {
      const parsed = parseAutoSettings(body);
      if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
      const zone = body?.timeZone;
      if (zone !== null && typeof zone !== "string") return NextResponse.json({ error: "Choose a time zone from the list" }, { status: 400 });
      await saveServerAutoSettings(r.actor, parsed.value, body?.zoneAtLoad, zone, body?.versionAtLoad);
    }
  } catch (e) {
    return refusal(e);
  }
  return NextResponse.json(await getServerAutoView());
}

export const GET = dirRoute(handleGET);
export const PUT = dirRoute(handlePUT);
