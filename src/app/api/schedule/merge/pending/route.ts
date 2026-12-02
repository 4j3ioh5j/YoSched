import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { mergeAccess } from "@/lib/merge-access";
import { bad } from "@/lib/merge-form";
import { loadPending, parsePendingRange } from "@/lib/merge-pending";

// Card #648 slice 2: the file changes shown on the schedule ("FL"), for the days the grid shows.
// Read in one snapshot, so each cell's live value and version agree with the pending cells.

async function handleGET(req: NextRequest) {
  const a = await mergeAccess();
  if (!a.ok) return a.response;
  const p = parsePendingRange(req.nextUrl.searchParams.get("start"), req.nextUrl.searchParams.get("end"));
  if (!p.ok) return bad(p.error);
  const view = await prisma.$transaction((tx) => loadPending(tx, p.range), { isolationLevel: "RepeatableRead" });
  return NextResponse.json(view);
}

export const GET = gated(handleGET);
