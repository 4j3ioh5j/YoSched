import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { parseLayout } from "@/lib/merge-layouts";
import { bad, isUniqueViolation, layoutData, layoutOut, loadLayoutTargets, readBody } from "@/lib/merge-store";

// Card #611 slice 3: saved column layouts. Each column points at an id that exists when it is
// saved; one deleted later is skipped by the matcher. Names are unique.

async function handleGET() {
  const { error } = await getSession("settings:view");
  if (error) return error;
  const rows = await prisma.mergeLayout.findMany({ orderBy: { name: "asc" } });
  return NextResponse.json({ layouts: rows.map(layoutOut) });
}

async function handlePOST(req: NextRequest) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const body = await readBody(req);
  const parsed = parseLayout(body, await loadLayoutTargets(prisma));
  if (!parsed.ok) return bad(parsed.error);
  try {
    const row = await prisma.mergeLayout.create({ data: layoutData(parsed.value) });
    return NextResponse.json({ layout: layoutOut(row) }, { status: 201 });
  } catch (e) {
    if (isUniqueViolation(e)) return bad(`A layout named "${parsed.value.name}" already exists. Choose another name.`, 409);
    throw e;
  }
}

export const GET = gated(handleGET);
export const POST = gated(handlePOST);
