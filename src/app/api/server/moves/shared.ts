import { NextResponse } from "next/server";
import { MoveError } from "@/lib/directory/company-moves";

// Card #613 slice 3a: what the move routes share.

/** A request body is at most this many bytes (counted as bytes, before it is copied). */
export const MAX_BODY = 1024;

/** The move's own refusals answer with their status; anything else (SessionEndedError → 401, NotServerAdminError
 *  → 403, a drain past its time → 503) goes on to dirRoute. */
export function moveRefusal(e: unknown): Response {
  if (e instanceof MoveError) return NextResponse.json({ error: e.message }, { status: e.status });
  throw e;
}

/** The page's copy of the move's updatedAt: an ISO time, or null. */
export function seenAt(v: unknown): string | null {
  return typeof v === "string" && v.length <= 40 && !Number.isNaN(Date.parse(v)) ? v : null;
}
