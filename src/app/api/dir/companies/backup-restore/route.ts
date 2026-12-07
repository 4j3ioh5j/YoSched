import { NextResponse } from "next/server";
import { exclusiveRoute } from "@/lib/write-gate";
import { listCompanySafety, restoreCompanyBackup } from "@/lib/directory/company-restore";
import { readRestoreRequest, restoreAuthority, restoreRefusal } from "@/lib/directory/company-restore-http";

// Card #753 slice D2: restore a company in place from its company package (made on this server) or from one
// of its safety copies; a complete safety copy of the company is written first. A Server Admin or an
// administrator of the company (?companyId=), decided before the file is read, then again before each step.
// Not a directory route: the restore takes the whole restore fence itself (exclusive), so it can't hold the
// directory gate shared meanwhile.

/** The company's safety copies on this server, newest first. */
async function handleGET(req: Request) {
  const who = await restoreAuthority(req);
  if (who instanceof NextResponse) return who;
  return NextResponse.json({ files: await listCompanySafety(who.companyId) });
}

async function handlePOST(req: Request) {
  const r = await readRestoreRequest(req);
  if (r instanceof NextResponse) return r;
  try {
    return NextResponse.json(await restoreCompanyBackup(r));
  } catch (e) {
    return restoreRefusal(e);
  }
}

export const GET = exclusiveRoute(handleGET);
export const POST = exclusiveRoute(handlePOST);
