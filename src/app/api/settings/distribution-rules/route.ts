// Card #1327: PUT {rule, value} → one distribution rule for every shift with a monthly share. Answers with each shift's
// value before, for Undo.
import { getSession } from "@/lib/auth-guard";
import { prisma } from "@/lib/prisma";
import { lockShiftDistribution } from "@/lib/shift-distribution";
import { isDistributionRule } from "@/lib/shift-share-link";
import { gated } from "@/lib/write-gate";
import { NextRequest, NextResponse } from "next/server";

async function handlePUT(req: NextRequest) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const { rule, value } = (await req.json()) ?? {};
  if (!isDistributionRule(rule) || typeof value !== "boolean") return NextResponse.json({ error: "Expected {rule, value}" }, { status: 400 });
  const before = await prisma.$transaction(async (tx) => {
    await lockShiftDistribution(tx);
    const rows = await tx.shiftType.findMany({ where: { shareLimit: true }, orderBy: { id: "asc" } });
    await tx.shiftType.updateMany({ where: { id: { in: rows.map((s) => s.id) } }, data: { [rule]: value } });
    return rows.map((s) => ({ id: s.id, was: s[rule] }));
  });
  return NextResponse.json({ rule, value, before });
}

export const PUT = gated(handlePUT);
