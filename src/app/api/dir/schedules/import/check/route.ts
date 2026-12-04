import { NextResponse } from "next/server";
import { dirRoute } from "@/lib/write-gate";
import { checkPackage } from "@/lib/directory/schedule-package";
import { importTarget } from "@/lib/directory/import-target";
import { readUpload, refusal } from "@/app/api/backup/http";

// Card #612 S5a: what a schedule package holds and how many of its people have a login here. Makes nothing.

async function handlePOST(req: Request) {
  const t = await importTarget(req);
  if (t instanceof NextResponse) return t;
  const up = await readUpload(req);
  if (up instanceof NextResponse) return up;
  try {
    return NextResponse.json(await checkPackage(up.bytes, up.passphrase));
  } catch (e) {
    return refusal(e);
  }
}

export const POST = dirRoute(handlePOST);
