import { NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { bad } from "@/lib/merge-store";
import { lockMergeFiles } from "@/lib/merge-rejections";

// Card #1021: forget what a file's columns and date column were answered as; its next merge asks
// them again. Its agreed values, pending changes and history stay. Under the file's lock, so a Show
// of the same file runs wholly before or after it.

type Ctx = { params: Promise<{ id: string }> };

async function handleDELETE(_req: Request, { params }: Ctx) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const { id } = await params;
  const forgotten = await prisma.$transaction(async (tx) => {
    await lockMergeFiles(tx, [id]);
    if (!(await tx.mergeFile.findUnique({ where: { id }, select: { id: true } }))) return null;
    return (await tx.mergeFileColumn.deleteMany({ where: { fileId: id } })).count;
  });
  if (forgotten === null) return bad("That file was forgotten. Reload the page.", 404);
  return NextResponse.json({ ok: true, forgotten });
}

export const DELETE = gated(handleDELETE);
