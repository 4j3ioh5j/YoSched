import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { SCHEDULE_KEYS_RETIRED } from "@/lib/backup/auto";

// Card #315 checked a schedule's new key here. Card #796 S2: schedule keys are retired (see ../key). A page opened
// before that is told so, after the same permission check as before; the body is never read and nothing changes.
async function handlePOST(_req: Request) { // eslint-disable-line @typescript-eslint/no-unused-vars
  const { error } = await getSession("data:backup");
  if (error) return error;
  return NextResponse.json({ error: SCHEDULE_KEYS_RETIRED }, { status: 410 });
}

export const POST = gated(handlePOST);
