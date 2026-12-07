import { NextResponse } from "next/server";
import { exclusiveRoute } from "@/lib/write-gate";
import { checkCompanyRestore } from "@/lib/directory/company-restore";
import { readRestoreRequest, restoreRefusal } from "@/lib/directory/company-restore-http";

// Card #753 slice D2: what restoring this file onto the company would do, changing nothing. A Server Admin or
// an administrator of the company (?companyId=), decided before the file is read.

async function handlePOST(req: Request) {
  const r = await readRestoreRequest(req);
  if (r instanceof NextResponse) return r;
  try {
    return NextResponse.json(await checkCompanyRestore(r));
  } catch (e) {
    return restoreRefusal(e);
  }
}

export const POST = exclusiveRoute(handlePOST);
