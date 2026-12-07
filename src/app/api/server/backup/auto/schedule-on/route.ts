import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute, gated } from "@/lib/write-gate";
import { NoScheduleError, ScheduleDeletedError, ScheduleErasedError, ScheduleUnavailableError, runInScheduleId } from "@/lib/schedule-context";
import { turnOnUnchosen } from "@/lib/backup/auto-service";
import { readSmallJson, refusal } from "@/app/api/backup/http";

// Card #796 S5b: the Admin home's Turn on, for a schedule whose automatic backup is off with nobody's choice
// recorded. Server administrators only (the list is theirs). Switching on is allowed to anyone who may back up, so a
// server administrator demoted meanwhile does nothing they could not; the write records the choice, in the
// schedule's own gate. A schedule changed since the page was loaded is refused (409).

const MAX_BODY = 1024;

const turnOn = gated(async () => {
  try {
    await turnOnUnchosen();
  } catch (e) {
    return refusal(e);
  }
  return NextResponse.json({ ok: true });
});

async function handlePOST(req: Request) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  // Review #5336: bytes, capped before the body is copied (the declared size first).
  const body = await readSmallJson(req, MAX_BODY);
  if (body instanceof NextResponse) return body;
  const id = body.scheduleId;
  if (typeof id !== "string" || !id || id.length > 64) return NextResponse.json({ error: "No schedule was named" }, { status: 400 });
  try {
    return await runInScheduleId(id, () => turnOn());
  } catch (e) {
    const json = (status: number) => NextResponse.json({ error: (e as Error).message }, { status });
    if (e instanceof NoScheduleError) return NextResponse.json({ error: "This schedule was not found. Reload the page." }, { status: 404 });
    if (e instanceof ScheduleDeletedError || e instanceof ScheduleErasedError) return json(410);
    if (e instanceof ScheduleUnavailableError) return json(503);
    throw e;
  }
}

// The directory gate shared for the whole request (as every server route), then the schedule's inside (gated):
// always "@directory" before a schedule gate; a shared hold is re-entrant.
export const POST = dirRoute(handlePOST);
