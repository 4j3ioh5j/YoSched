import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { mergeAccess } from "@/lib/merge-access";
import { bad } from "@/lib/merge-form";
import { loadPending, parsePendingRange } from "@/lib/merge-pending";
import { asksFor } from "@/lib/merge-settings";

// Card #648 slice 2: the file changes shown on the schedule ("FM"), for the days the grid shows.
// Read in one snapshot, so each cell's live value and version agree with the pending cells.

async function handleGET(req: NextRequest) {
  const a = await mergeAccess();
  if (!a.ok) return a.response;
  const p = parsePendingRange(req.nextUrl.searchParams.get("start"), req.nextUrl.searchParams.get("end"));
  if (!p.ok) return bad(p.error);
  const view = await prisma.$transaction((tx) => loadPending(tx, p.range), { isolationLevel: "RepeatableRead" });
  // Card #1019: per kind of difference, whether approving the file's value needs the cell's choice
  // (decide checks it again). askYoschedOnly (card #1015) stays for pages loaded before this card.
  const asks = asksFor(a.settings);
  return NextResponse.json({ ...view, askYoschedOnly: asks.yoschedOnly, asks });
}

export const GET = gated(handleGET);
