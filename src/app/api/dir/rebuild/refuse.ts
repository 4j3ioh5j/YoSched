import { NextResponse } from "next/server";
import { FirstRunOpenError } from "@/lib/directory/provision";
import { NotServerAdminError, SessionEndedError } from "@/lib/directory/dir-write";
import { NotRebuildingError } from "@/lib/directory/rebuild";
import { refusal } from "@/app/api/backup/http";

/** Card #686: the rebuild routes' refusals → a status and the sentence to show. Anything else is
 *  rethrown (a 500, logged). */
export function rebuildRefusal(e: unknown): NextResponse {
  if (e instanceof FirstRunOpenError || e instanceof NotRebuildingError) return NextResponse.json({ error: e.message }, { status: 409 });
  if (e instanceof SessionEndedError) return NextResponse.json({ error: e.message }, { status: 401 });
  if (e instanceof NotServerAdminError) return NextResponse.json({ error: e.message }, { status: 403 });
  return refusal(e); // a damaged or wrong file (422), a busy backup (409); else rethrown
}
