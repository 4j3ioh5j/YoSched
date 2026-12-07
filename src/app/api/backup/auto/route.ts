import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { parseAutoSettings } from "@/lib/backup/auto";
import { getAutoView, saveAutoSettings, setAutoEnabled } from "@/lib/backup/auto-service";
import { refusal } from "../http";

// Card #315: automatic daily backups — what is set, how it is going, and changing it.
async function handleGET() {
  const { error, loginId } = await getSession("data:backup");
  if (error) return error;
  return NextResponse.json(await getAutoView(new Date(), { loginId }));
}

/** { enabled: boolean } switches on or off; otherwise the time and how many copies to keep. */
async function handlePUT(req: Request) {
  const { error, loginId } = await getSession("data:backup");
  if (error) return error;
  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
  try {
    if (body && typeof body.enabled === "boolean" && Object.keys(body).length === 1) {
      await setAutoEnabled(body.enabled, { loginId }); // card #796 S5: off only by a server administrator
    } else {
      const parsed = parseAutoSettings(body);
      if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
      // Card #320: the time is a clock time in the zone the page showed; a stale page is refused.
      await saveAutoSettings(parsed.value, body?.zoneAtLoad);
    }
  } catch (e) {
    return refusal(e);
  }
  return NextResponse.json(await getAutoView(new Date(), { loginId }));
}

export const GET = gated(handleGET);
export const PUT = gated(handlePUT);
