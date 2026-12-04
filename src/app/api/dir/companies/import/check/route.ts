import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { checkCompanyPackage } from "@/lib/directory/company-package";
import { readUpload, refusal } from "@/app/api/backup/http";

// Card #612 S5b: what a company package holds and how many of its people have a login here. Makes nothing.
// Server administrators only, decided before the upload is read.

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const up = await readUpload(req);
  if (up instanceof NextResponse) return up;
  try {
    return NextResponse.json(await checkCompanyPackage(up.bytes, up.passphrase));
  } catch (e) {
    return refusal(e);
  }
}

export const POST = dirRoute(handlePOST);
