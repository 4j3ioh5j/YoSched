import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { parseLayout } from "@/lib/merge-layouts";
import { bad, isUniqueViolation, layoutData, layoutOut, loadLayoutTargets, parseStamp, readBody, stale } from "@/lib/merge-store";

// Card #611 slice 3: edit or delete one saved layout. An edit names the time the page loaded the
// layout; a file that used a deleted layout keeps its agreed values and simply has no layout.

type Ctx = { params: Promise<{ id: string }> };

async function handlePUT(req: NextRequest, { params }: Ctx) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const { id } = await params;
  const body = await readBody(req);
  const atLoad = parseStamp(body?.updatedAtAtLoad);
  if (!atLoad.ok || atLoad.value === null) return bad("Reload the page and try again (the page did not say when it loaded the layout).");
  const parsed = parseLayout(body, await loadLayoutTargets(prisma));
  if (!parsed.ok) return bad(parsed.error);
  try {
    const { count } = await prisma.mergeLayout.updateMany({ where: { id, updatedAt: atLoad.value }, data: layoutData(parsed.value) });
    if (count === 0) {
      const exists = await prisma.mergeLayout.findUnique({ where: { id }, select: { id: true } });
      return exists ? stale("this layout") : bad("That layout was deleted. Reload the page.", 404);
    }
  } catch (e) {
    if (isUniqueViolation(e)) return bad(`A layout named "${parsed.value.name}" already exists. Choose another name.`, 409);
    throw e;
  }
  const row = await prisma.mergeLayout.findUnique({ where: { id } });
  if (!row) return bad("That layout was deleted. Reload the page.", 404);
  return NextResponse.json({ layout: layoutOut(row) });
}

async function handleDELETE(req: NextRequest, { params }: Ctx) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const { id } = await params;
  // A delete names the version the page loaded, like an edit: a page loaded before someone
  // else's change must not delete what it never saw.
  const atLoad = parseStamp((await readBody(req))?.updatedAtAtLoad);
  if (!atLoad.ok || atLoad.value === null) return bad("Reload the page and try again (the page did not say which version it loaded).");
  const { count } = await prisma.mergeLayout.deleteMany({ where: { id, updatedAt: atLoad.value } });
  if (count === 0 && (await prisma.mergeLayout.findUnique({ where: { id }, select: { id: true } }))) return stale("this layout");
  return NextResponse.json({ ok: true });
}

export const PUT = gated(handlePUT);
export const DELETE = gated(handleDELETE);
