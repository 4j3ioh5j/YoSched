import { NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { mergeAccess } from "@/lib/merge-access";

// Card #611 slice 5: the merge history (the runs kept by the File merge setting's days).

async function handleGET() {
  const a = await mergeAccess();
  if (!a.ok) return a.response;
  const since = new Date(Date.now() - a.settings.historyDays * 86_400_000);
  const runs = await prisma.mergeRun.findMany({
    where: { createdAt: { gte: since } },
    orderBy: { createdAt: "desc" },
    take: 200,
    select: { id: true, fileLabel: true, userName: true, fileName: true, rangeStart: true, rangeEnd: true, direction: true, counts: true, undoState: true, undoneAt: true, createdAt: true },
  });
  return NextResponse.json({
    runs: runs.map((r) => ({ ...r, rangeStart: r.rangeStart.toISOString().slice(0, 10), rangeEnd: r.rangeEnd.toISOString().slice(0, 10) })),
  });
}

export const GET = gated(handleGET);
