import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { SCHEDULE_KEYS_RETIRED } from "@/lib/backup/auto";

// Card #315 made a schedule's own key here. Card #796 S2: schedule keys are retired (a schedule's automatic files
// are locked with the server's key and its company's). A page opened before that is told so, after the same
// permission check as before; nothing is made.
async function handlePOST(_req: Request) { // eslint-disable-line @typescript-eslint/no-unused-vars
  const { error } = await getSession("data:backup");
  if (error) return error;
  return NextResponse.json({ error: SCHEDULE_KEYS_RETIRED }, { status: 410 });
}

export const POST = gated(handlePOST);
