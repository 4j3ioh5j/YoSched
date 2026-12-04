import { NextResponse } from "next/server";
import { getDirectorySession } from "@/lib/auth-guard";
import { dirRoute } from "@/lib/write-gate";
import { resumeRebuilding } from "@/lib/directory/rebuild";
import { rebuildRefusal } from "../../refuse";

// Card #686: a server administrator finishes a schedule a rebuild left unfinished (its storage
// area is made again from scratch, then the ready flip).

type Ctx = { params: Promise<{ id: string }> };

async function handlePOST(_req: Request, { params }: Ctx) {
  const r = await getDirectorySession({ serverAdmin: true });
  if (r.error) return r.error;
  const { id } = await params;
  try {
    return NextResponse.json(await resumeRebuilding(r.actor, id));
  } catch (e) {
    return rebuildRefusal(e);
  }
}

export const POST = dirRoute(handlePOST);
