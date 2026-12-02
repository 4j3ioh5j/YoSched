import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { buildAutoScheduleInput } from "@/lib/build-auto-schedule-input";
import { prisma } from "@/lib/prisma";
import { mayMerge, mergeSettingsFromRow } from "@/lib/merge-settings";
import { owningMonthKey, isValidDateRange } from "@/lib/auto-clear";
import { gated } from "@/lib/write-gate";
import { factorsForClient, FACTORS_HEADER } from "@/lib/autogen-factor-order";

// Serves the engine input bundle (same data the POST generator runs on) so Live
// mode can run client-side what-if re-solves without a round-trip per edit (#231).
// Unlike POST (which only returns the resulting schedule), this returns the RAW
// input — including per-staff scheduleRequests and availability rules. Those have
// their own visibility model, so this endpoint requires requests:view IN ADDITION
// to schedule:auto: you can only obtain the raw request data if you're already
// entitled to view requests. The client engine still gets the full request set it
// needs for a correct re-solve.
async function handleGET(req: NextRequest) {
  const { error, permissions } = await getSession(["schedule:auto", "requests:view"]);
  if (error) return error;

  const startDate = req.nextUrl.searchParams.get("start");
  const endDate = req.nextUrl.searchParams.get("end");
  if (!startDate || !endDate) {
    return NextResponse.json({ error: "start and end query params required" }, { status: 400 });
  }

  // Card #174: Live re-solves see the same frozen earlier month as POST/PUT.
  const runMonth = isValidDateRange(startDate, endDate) ? owningMonthKey(startDate, endDate) : undefined;
  // Card #648 slice 6: the raw file values waiting on the schedule go only to someone who may see
  // them (who may merge, as GET /api/schedule/merge/pending asks); Live re-solves without them otherwise.
  const merge = mergeSettingsFromRow(await prisma.mergeSettings.findUnique({ where: { id: "default" } }) as Record<string, unknown> | null);
  const input = await buildAutoScheduleInput(startDate, endDate, { runMonth, fileProposals: mayMerge(permissions ?? [], merge) });
  // Card #467: an older open tab's engine would fall back to its default order on a factor row it
  // doesn't know, so the newest rows go only to a browser that lists them.
  if (input.factorOrder) input.factorOrder = factorsForClient(input.factorOrder, req.headers.get(FACTORS_HEADER));
  return NextResponse.json(input);
}

export const GET = gated(handleGET);
