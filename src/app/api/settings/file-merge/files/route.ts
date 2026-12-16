import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { bad, fileOut, isMissingReference, isUniqueViolation, parseFileIdentity, readBody } from "@/lib/merge-store";

// Card #611 slice 3: file identities ("Shared MD schedule"), named once. Each keeps the values
// both sides last agreed on, which tell a one-sided change from a conflict.

async function handleGET() {
  const { error } = await getSession("settings:view");
  if (error) return error;
  const rows = await prisma.mergeFile.findMany({
    orderBy: { name: "asc" },
    select: { id: true, name: true, layoutId: true, updatedAt: true, _count: { select: { baselines: true, columns: true } } },
  });
  return NextResponse.json({ files: rows.map(fileOut) });
}

async function handlePOST(req: NextRequest) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const body = await readBody(req);
  if (!body) return bad("Send the file's name.");
  const parsed = parseFileIdentity(body);
  if (!parsed.ok) return bad(parsed.error);
  if (parsed.layoutId && !(await prisma.mergeLayout.findUnique({ where: { id: parsed.layoutId }, select: { id: true } }))) {
    return bad("That layout was deleted. Reload the page and choose again.");
  }
  try {
    const row = await prisma.mergeFile.create({ data: { name: parsed.name, layoutId: parsed.layoutId } });
    return NextResponse.json({ file: fileOut({ ...row, _count: { baselines: 0, columns: 0 } }) }, { status: 201 });
  } catch (e) {
    if (isUniqueViolation(e)) return bad(`A file named "${parsed.name}" already exists. Choose another name.`, 409);
    if (isMissingReference(e)) return bad("That layout was deleted. Reload the page and choose again.");
    throw e;
  }
}

export const GET = gated(handleGET);
export const POST = gated(handlePOST);
