import { NextResponse } from "next/server";
import { ServerAdminChangeError, ServerAdminGuardError, SERVER_ADMIN_GUARD } from "@/lib/directory/logins";

// Card #802: what the server administrators' routes share.

/** A request body is at most this many bytes (counted as bytes, before it is copied). */
export const MAX_BODY = 1024;

/** The change's own refusals answer with their status (the last server administrator: 409); anything else
 *  (SessionEndedError → 401, NotServerAdminError → 403) goes on to dirRoute. */
export function serverAdminRefusal(e: unknown): Response {
  if (e instanceof ServerAdminChangeError) return NextResponse.json({ error: e.message }, { status: e.status });
  if (e instanceof ServerAdminGuardError) return NextResponse.json({ error: SERVER_ADMIN_GUARD }, { status: 409 });
  throw e;
}
