import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { mergeAccess } from "@/lib/merge-access";
import { bad } from "@/lib/merge-form";
import { loadTimeline, monthBounds, timelineFiles } from "@/lib/merge-timeline";

// Card #1030 S4: one file's timeline for one month (src/lib/merge-timeline.ts), or (?files=1) the files
// it can show. Read only, under the history's rule ("who may merge"), in one snapshot.

async function handleGET(req: NextRequest) {
  const a = await mergeAccess();
  if (!a.ok) return a.response;
  const sp = req.nextUrl.searchParams;
  if (sp.get("files") === "1") return NextResponse.json({ files: await timelineFiles(prisma) });
  const fileId = sp.get("fileId");
  if (!fileId || fileId.length > 64) return bad("Choose a file.");
  const month = sp.get("month");
  if (!monthBounds(month)) return bad("Choose a month.");
  const t = await prisma.$transaction((tx) => loadTimeline(tx, fileId, month!), { isolationLevel: "RepeatableRead", timeout: 30_000 });
  if (!t) return bad("This file is no longer known. It may have been forgotten.", 404);
  return NextResponse.json({ ...t, kept: { historyDays: a.settings.historyDays, fileDays: a.settings.fileDays } });
}

export const GET = gated(handleGET);
