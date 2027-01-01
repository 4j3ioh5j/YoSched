import { getSession } from "@/lib/auth-guard";
import { prisma } from "@/lib/prisma";
import { NextRequest, NextResponse } from "next/server";
import { gated } from "@/lib/write-gate";

async function handlePOST(req: NextRequest) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const { ids } = (await req.json()) as { ids: string[] };
  if (!Array.isArray(ids) || ids.length === 0) {
    return NextResponse.json({ error: "ids array required" }, { status: 400 });
  }

  await prisma.$transaction(async (tx) => {
    for (const [i, id] of ids.entries()) await tx.shiftType.update({ where: { id }, data: { sortOrder: i } });
  });

  return NextResponse.json({ ok: true });
}

export const POST = gated(handlePOST);
