import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { bad, fileOut, isMissingReference, isUniqueViolation, parseFileIdentity, parseStamp, readBody, stale } from "@/lib/merge-store";

// Card #611 slice 3: rename a file identity or change its layout (naming the time the page loaded
// it), or forget it. Forgetting deletes its agreed values, so its next merge is a first sync; its
// merge history stays, under the name it had.

type Ctx = { params: Promise<{ id: string }> };

async function handlePUT(req: NextRequest, { params }: Ctx) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const { id } = await params;
  const body = await readBody(req);
  if (!body) return bad("Send the file's name.");
  const atLoad = parseStamp(body.updatedAtAtLoad);
  if (!atLoad.ok || atLoad.value === null) return bad("Reload the page and try again (the page did not say when it loaded the file).");
  const parsed = parseFileIdentity(body);
  if (!parsed.ok) return bad(parsed.error);
  if (parsed.layoutId && !(await prisma.mergeLayout.findUnique({ where: { id: parsed.layoutId }, select: { id: true } }))) {
    return bad("That layout was deleted. Reload the page and choose again.");
  }
  try {
    const { count } = await prisma.mergeFile.updateMany({ where: { id, updatedAt: atLoad.value }, data: { name: parsed.name, layoutId: parsed.layoutId } });
    if (count === 0) {
      const exists = await prisma.mergeFile.findUnique({ where: { id }, select: { id: true } });
      return exists ? stale("this file") : bad("That file was forgotten. Reload the page.", 404);
    }
  } catch (e) {
    if (isUniqueViolation(e)) return bad(`A file named "${parsed.name}" already exists. Choose another name.`, 409);
    if (isMissingReference(e)) return bad("That layout was deleted. Reload the page and choose again.");
    throw e;
  }
  const row = await prisma.mergeFile.findUnique({
    where: { id },
    select: { id: true, name: true, layoutId: true, updatedAt: true, _count: { select: { baselines: true, columns: true } } },
  });
  if (!row) return bad("That file was forgotten. Reload the page.", 404);
  return NextResponse.json({ file: fileOut(row) });
}

async function handleDELETE(req: NextRequest, { params }: Ctx) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const { id } = await params;
  // A delete names the version the page loaded, like an edit: a page loaded before someone
  // else's change must not delete what it never saw.
  const atLoad = parseStamp((await readBody(req))?.updatedAtAtLoad);
  if (!atLoad.ok || atLoad.value === null) return bad("Reload the page and try again (the page did not say which version it loaded).");
  const { count } = await prisma.mergeFile.deleteMany({ where: { id, updatedAt: atLoad.value } });
  if (count === 0 && (await prisma.mergeFile.findUnique({ where: { id }, select: { id: true } }))) return stale("this file");
  return NextResponse.json({ ok: true });
}

export const PUT = gated(handlePUT);
export const DELETE = gated(handleDELETE);
