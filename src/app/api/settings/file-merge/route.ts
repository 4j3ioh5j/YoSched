import { NextRequest, NextResponse } from "next/server";
import { getSession } from "@/lib/auth-guard";
import { gated } from "@/lib/write-gate";
import { prisma } from "@/lib/prisma";
import { mergeSettingsFromRow, parseMergeSettings } from "@/lib/merge-settings";
import { bad, isUniqueViolation, iso, parseStamp, readBody, stale } from "@/lib/merge-store";

// Card #611 slice 3: Settings › File merge. One row (id "default"), saved whole. The page sends
// the time it loaded the row (null when there was none); a page loaded before another save is
// refused with 409. The reply is the row as stored, with its own time, read in one go.

const ID = "default";

async function current() {
  const row = await prisma.mergeSettings.findUnique({ where: { id: ID } });
  return { settings: mergeSettingsFromRow(row as Record<string, unknown> | null), updatedAt: iso(row?.updatedAt) };
}

async function handleGET() {
  const { error } = await getSession("settings:view");
  if (error) return error;
  return NextResponse.json(await current());
}

async function handlePUT(req: NextRequest) {
  const { error } = await getSession("settings:edit");
  if (error) return error;
  const body = await readBody(req);
  if (!body) return bad("Send the File merge settings.");
  const parsed = parseMergeSettings(body.settings);
  if (!parsed.ok) return bad(parsed.error);
  // Card #631: only a current dedicated column can be left out of the import.
  if (parsed.value.skipDedicatedIds.length) {
    const ded = await prisma.shiftType.findMany({ where: { id: { in: parsed.value.skipDedicatedIds }, dedicatedColumn: true }, select: { id: true } });
    if (ded.length !== parsed.value.skipDedicatedIds.length) return bad("A column in \"Columns a merge imports\" is no longer a dedicated column. Reload the page and try again.");
  }
  const atLoad = parseStamp(body.updatedAtAtLoad);
  if (!atLoad.ok) return bad("Reload the page and try again (the page did not say when it loaded the settings).");
  if (atLoad.value === null) {
    try {
      await prisma.mergeSettings.create({ data: { id: ID, ...parsed.value } });
    } catch (e) {
      if (isUniqueViolation(e)) return stale("the File merge settings");
      throw e;
    }
  } else {
    const { count } = await prisma.mergeSettings.updateMany({ where: { id: ID, updatedAt: atLoad.value }, data: parsed.value });
    if (count === 0) return stale("the File merge settings");
  }
  return NextResponse.json(await current());
}

export const GET = gated(handleGET);
export const PUT = gated(handlePUT);
