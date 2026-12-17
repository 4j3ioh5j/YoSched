import { NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { getConnectorSession } from "@/lib/connector-auth";
import { currentScheduleRef } from "@/lib/schedule-context";
import { getSchedule } from "@/lib/directory/schedules";

// Card #1029 S1: the macro's Test connection. A connector key only (never the sign-in cookie); it
// answers which schedule and person the key reaches, so the person can see it is the right one.
// Reads only (lastUsedAt aside).

async function handleGET(req: Request) {
  const s = await getConnectorSession(req);
  if (!s.ok) return s.response;
  const ref = currentScheduleRef();
  const schedule = ref ? await getSchedule(ref.id) : null;
  return NextResponse.json(
    { ok: true, schedule: schedule?.name ?? null, person: s.value.userName, keyName: s.value.keyName, keyExpires: s.value.keyExpires.toISOString(), get: s.value.scope === "send-get" },
    // charset named: the macro's WinHttp decodes the text by it (names with accents).
    { headers: { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" } },
  );
}

export const GET = gated(handleGET);
