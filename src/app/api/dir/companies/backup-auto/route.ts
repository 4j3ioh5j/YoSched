import { NextResponse } from "next/server";
import { dirRoute } from "@/lib/write-gate";
import { getCompanyAutoView, parseCompanyAutoSettings, saveCompanyAutoSettings, setCompanyAutoEnabled } from "@/lib/backup/company-auto";
import { companyFromQuery, companyKeyCaller, companyKeyRefusal } from "../backup-key/who";
import { readSmallJson } from "@/app/api/backup/http";

// Card #796 S4: a company's automatic backup, for its administrators and the server administrators (the company
// page). GET ?companyId= shows it; PUT ?companyId= { enabled } switches it (off: a server administrator only,
// decision #116), otherwise { autoTime, timeZone (null = the server's), keepDaily, keepWeekly, keepMonthly,
// versionAtLoad } saves the time and the keep counts. Who may is decided before the body is read (capped); the
// service decides again inside its write.

const view = async (companyId: string, isServerAdmin: boolean) =>
  NextResponse.json(await getCompanyAutoView(companyId, { isServerAdmin }), { headers: { "cache-control": "no-store" } });

async function handleGET(req: Request) {
  const companyId = new URL(req.url).searchParams.get("companyId") ?? "";
  const who = await companyKeyCaller(companyId);
  if (who.error) return who.error;
  return view(companyId, who.isServerAdmin);
}

async function handlePUT(req: Request) {
  const at = companyFromQuery(req);
  if (at.error) return at.error;
  const who = await companyKeyCaller(at.companyId);
  if (who.error) return who.error;
  const body = await readSmallJson(req);
  if (body instanceof NextResponse) return body;
  try {
    if (typeof body.enabled === "boolean" && Object.keys(body).length === 1) {
      await setCompanyAutoEnabled(who.actor, at.companyId, body.enabled);
    } else {
      const parsed = parseCompanyAutoSettings(body);
      if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
      await saveCompanyAutoSettings(who.actor, at.companyId, parsed.value, body.versionAtLoad);
    }
  } catch (e) {
    return companyKeyRefusal(e);
  }
  return view(at.companyId, who.isServerAdmin);
}

export const GET = dirRoute(handleGET);
export const PUT = dirRoute(handlePUT);
