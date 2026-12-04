import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { discardRebuilding } from "@/lib/directory/rebuild";
import { rebuildRefusal } from "../refuse";

// Card #686: a server administrator discards a schedule a rebuild left unfinished: its storage
// area, its row and its addresses. Only a 'rebuilding' schedule (rechecked under the lock).

type Ctx = { params: Promise<{ id: string }> };

async function handleDELETE(_req: Request, { params }: Ctx) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const { id } = await params;
  try {
    await discardRebuilding(r.actor, id);
    return NextResponse.json({ ok: true });
  } catch (e) {
    return rebuildRefusal(e);
  }
}

export const DELETE = dirRoute(handleDELETE);
